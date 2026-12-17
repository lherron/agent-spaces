/** Slice 3: discovery, both modes without a reachable upstream, and the shared inspection core. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HELLO_PARAMS } from '../aspd-compare/cases.ts'
import { diffMaps, normalize } from '../aspd-compare/compare-core.ts'
import { evalCtx } from './cases/unserved.ts'
import { ctxFor } from './ctx.ts'
import { type Rig, drive, frame, logLines, startRig } from './rig.ts'

export async function checkOperations(rig: Rig, binary: string) {
  const fronted = await startRig(join(rig.scratch, 'fronted'), binary, [
    '--upstream',
    join(rig.scratch, 'no-upstream.sock'),
  ])
  const problems: string[] = []
  const evidence: Record<string, unknown> = {}
  try {
    for (const [mode, r] of [
      ['sole', rig],
      ['fronted', fronted],
    ] as const) {
      const discovery = await drive(r.socket, [
        frame(1, 'aspc.hello', HELLO_PARAMS),
        frame(2, 'surface', {}),
        frame(3, 'version', {}),
      ])
      evidence[mode] = discovery
      for (const [op, expected] of [
        ['catalogAgents', true],
        ['inspectAgent', true],
        ['catalogAgentInspection', true],
        ['inspectAgentSelection', true],
        ['prepareProcessInvocation', false],
      ] as const) {
        const surface = discovery[1]?.result?.ops?.find(
          (item: { op: string }) => item.op === `aspc.${op}`
        )
        if (
          discovery[0]?.result?.capabilities?.[op] !== expected ||
          surface?.supported !== expected ||
          discovery[2]?.result?.capabilities?.[`aspc.${op}`] !== expected
        )
          problems.push(`${mode}: discovery ${op} must report ${expected}`)
      }
      const evaluationContext = evalCtx(ctxFor(r.stage, r.bases, r.scratch, 'entry-equivalence'))
      evaluationContext.identifiers = {
        agentId: 'pathmark-dev',
        agentName: 'pathmark-dev',
        projectId: 'project',
        mode: 'task',
        scope: 'agent:pathmark-dev:project:project',
        lane: 'primary',
        harness: 'claude',
        presentation: false,
      } as typeof evaluationContext.identifiers
      const request = {
        schemaVersion: 'agent-inspection-request/v2',
        identifiers: evaluationContext.identifiers,
        declaredOverrides: {},
      }
      const [, direct] = await drive(r.socket, [
        frame(1, 'aspc.hello', HELLO_PARAMS),
        frame(2, 'aspc.inspectAgent', { request, evaluationContext }),
      ])
      const [, placed] = await drive(r.socket, [
        frame(1, 'aspc.hello', HELLO_PARAMS),
        frame(2, 'aspc.inspectRuntimePlacement', {
          schemaVersion: 'aspc-inspect-runtime-placement-request/v1',
          context: {
            agentId: 'pathmark-dev',
            agentRoot: evaluationContext.paths.agentRoot,
            cwd: r.stage.projectRoot,
            runMode: 'task',
            provisionDirectives: { harness: 'claude' },
            project: { mode: 'root', projectRoot: r.stage.projectRoot, projectId: 'project' },
          },
        }),
      ])
      if (direct?.result?.ok !== true || placed?.result?.ok !== true)
        problems.push(`${mode}: inspection entries must both succeed`)
      // Only the already measured inspection profile id is volatile. Every other
      // inspection field (including all parts and their diagnostics) must agree.
      const entry = {
        kind: 'call',
        id: 'entry-equivalence',
        method: 'aspc.inspectAgent',
        params: {},
      } as const
      const shape = (reply: typeof direct) => [
        {},
        { result: { inspection: reply?.result?.inspection } },
      ]
      const diffs = diffMaps(
        normalize(entry, shape(direct), new Map()),
        normalize(entry, shape(placed), new Map())
      )
      if (diffs.length) problems.push(`${mode}: inspection entry drift: ${JSON.stringify(diffs)}`)
      evidence[`${mode}-inspection`] = { direct, placed, diffs }
      for (const [method, params, code, reason, appCode] of [
        ['catalogAgents', { evaluationContext }, undefined, undefined, undefined],
        ['catalogAgents', {}, -32602, 'invalid_params', undefined],
        ['catalogAgentInspection', {}, undefined, undefined, undefined],
        [
          'catalogAgentInspection',
          { projectId: 'raspd-sole-nonexistent-project' },
          -32603,
          'internal_error',
          'AGENT_INSPECTION_PROJECT_NOT_FOUND',
        ],
        ['inspectAgentSelection', {}, -32602, 'invalid_params', undefined],
        // Identifiers only: no caller-supplied path, root or environment.
        ['catalogAgentInspection', { agentsRoot: '/tmp' }, -32602, 'invalid_params', undefined],
        [
          'inspectAgentSelection',
          { agentId: 'pathmark-dev', request, evaluationContext },
          -32602,
          'invalid_params',
          undefined,
        ],
        ['prepareProcessInvocation', {}, -32601, 'op_unsupported', undefined],
      ] as const) {
        const [, reply] = await drive(r.socket, [
          frame(1, 'aspc.hello', HELLO_PARAMS),
          frame(2, `aspc.${method}`, params),
        ])
        if (
          code === undefined
            ? !Array.isArray(reply?.result?.agents)
            : reply?.error?.code !== code ||
              reply?.error?.data?.reason !== reason ||
              reply?.error?.data?.code !== appCode
        )
          problems.push(`${mode}: ${method} returned ${JSON.stringify(reply)}`)
      }
      // tools: "none" gives Claude no tools and no MCP servers, and an ordinary
      // compile is the control. A harness that can't enforce it refuses.
      const c = ctxFor(r.stage, r.bases, r.scratch, 'tool-policy')
      const compile = async (harness: string, tools?: string) => {
        const params = c.base('compile:claude-code:dev')
        params.compileRequest.requested = { harness }
        if (tools !== undefined)
          params.compileRequest.selectionContext = { summonDirectives: { tools } }
        const [, reply] = await drive(r.socket, [
          frame(1, 'aspc.hello', HELLO_PARAMS),
          frame(2, 'aspc.compileHarnessInvocation', params),
        ])
        return reply?.result
      }
      const spec = (result: Awaited<ReturnType<typeof compile>>) =>
        result?.plan?.execution?.dispatchRequest?.startRequest?.spec
      const restricted = spec(await compile('claude', 'none'))
      const ordinary = spec(await compile('claude'))
      const args: string[] = restricted?.process?.args ?? []
      if (
        restricted?.harness?.toolPolicy !== 'none' ||
        args[args.indexOf('--tools') + 1] !== '' ||
        !args.includes('--tools') ||
        !args.includes('--strict-mcp-config') ||
        args.includes('--mcp-config')
      )
        problems.push(`${mode}: tools none compiled ${JSON.stringify(restricted)}`)
      if (
        !Array.isArray(ordinary?.process?.args) ||
        ordinary.harness.toolPolicy !== undefined ||
        ordinary.process.args.includes('--strict-mcp-config')
      )
        problems.push(`${mode}: ordinary compile is restricted ${JSON.stringify(ordinary)}`)
      for (const [harness, tools] of [
        ['codex', 'none'],
        ['claude', 'some'],
      ] as const) {
        const refused = await compile(harness, tools)
        if (refused?.ok !== false)
          problems.push(`${mode}: ${harness} accepted tools ${tools}: ${JSON.stringify(refused)}`)
        evidence[`${mode}-tools-${harness}-${tools}`] = refused
      }
      // On macOS every shell of a Claude or Codex seat finds the git guard first,
      // even after the operator's own startup files rebuild PATH.
      for (const id of ['compile:claude-code:dev', 'compile:codex-hrcpty-headless:dev']) {
        if (process.platform !== 'darwin') break
        const [, reply] = await drive(r.socket, [
          frame(1, 'aspc.hello', HELLO_PARAMS),
          frame(2, 'aspc.compileHarnessInvocation', c.base(id)),
        ])
        const env = spec(reply?.result)?.process?.lockedEnv ?? {}
        const path = join(env.ZDOTDIR ?? '', 'bin', 'git')
        const guard = existsSync(path) ? realpathSync(path) : `missing ${path}`
        const home = join(r.scratch, 'operator-home')
        mkdirSync(home, { recursive: true })
        for (const rc of ['.zshenv', '.zprofile'])
          writeFileSync(join(home, rc), 'path=(/opt/homebrew/bin /usr/bin $path)\n')
        for (const argv of [
          ['/bin/zsh', '-c'],
          ['/bin/zsh', '-lc'],
        ]) {
          const run = spawnSync(
            argv[0] as string,
            [argv[1] as string, 'command -v git; git --version'],
            {
              env: { HOME: home, PATH: '/usr/bin:/bin', ZDOTDIR: env.ZDOTDIR ?? '' },
              encoding: 'utf8',
            }
          )
          if (run.status !== 0 || !run.stdout.startsWith(`${guard}\ngit version`))
            problems.push(`${mode}: ${id} ${argv[1]} git guard: ${run.stdout}${run.stderr}`)
        }
      }
      // The owner keeps projecting the five changed operations through aspd.op.
      let document:
        | {
            nodes?: { type: string; payload: { op?: string; native?: number; relayed?: number } }[]
          }
        | undefined
      for (const deadline = Date.now() + 5_000; Date.now() < deadline; ) {
        const [readback] = await drive(
          join(r.scratch, 'kernel.sock'),
          [JSON.stringify({ id: 'slice3', op: 'graph.inspect', args: { graph: 'aspd' } })],
          5_000
        )
        document = readback?.result
        const ops = document?.nodes?.filter((n) => n.type === 'aspd.op').map((n) => n.payload) ?? []
        if (
          [
            'catalogAgents',
            'inspectAgent',
            'catalogAgentInspection',
            'inspectAgentSelection',
            'prepareProcessInvocation',
          ].every((op) =>
            ops.some((n) => n.op === `aspc.${op}` && (n.native ?? 0) > 0 && n.relayed === 0)
          )
        )
          break
        await Bun.sleep(100)
      }
      evidence[`${mode}-kernel`] = document
      const projected =
        document?.nodes?.filter((n) => n.type === 'aspd.op').map((n) => n.payload) ?? []
      if (
        ![
          'catalogAgents',
          'inspectAgent',
          'catalogAgentInspection',
          'inspectAgentSelection',
          'prepareProcessInvocation',
        ].every((op) =>
          projected.some((n) => n.op === `aspc.${op}` && (n.native ?? 0) > 0 && n.relayed === 0)
        )
      )
        problems.push(`${mode}: kernel must project all five operations as native, zero relayed`)
    }
  } finally {
    await fronted.stop()
  }
  const log = logLines(fronted.log, 0).lines
  const relays = log.filter((l) => l.event === 'rpc.request' && l.data?.servedBy !== 'native')
  if (relays.length) problems.push(`fronted operations relayed ${relays.length} calls`)
  evidence['fronted-relay-count'] = relays.length
  return { problems, evidence }
}
