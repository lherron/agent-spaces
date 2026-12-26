import { spawn } from 'node:child_process'
/**
 * Admission conformance matrix — ROWS (T-07860, contract hcs T-07843 §9).
 *
 * Rows are REGISTRY-DRIVEN: the runner enumerates
 * `createDriverRegistry(buildMatrixDrivers(...)).summaries()` and drops only
 * `noop-driver`. A driver kind that appears in the registry with no recipe here
 * is a row FAILURE (`no_recipe`), never a silent omission — that is how a new
 * driver becomes a row automatically instead of quietly not being tested.
 *
 * A missing real dependency (binary / auth / tmux) is likewise a row FAILURE,
 * never a skip (standing pre-HRC rule).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { AspcUnixClient } from 'spaces-aspc-protocol/unix-client'

import {
  detectAgentLocalComponents,
  harnessRegistry,
  planPlacementRuntime,
  prepareAgentToolRuntime,
  prepareCodexRuntimeHome,
} from 'spaces-execution'
import type {
  InvocationRuntimeContext,
  InvocationStartRequest,
} from 'spaces-harness-broker-protocol'
import type {
  BrokerPermissionPolicy,
  CompiledExecution,
  RuntimeCompileRequest,
} from 'spaces-runtime-contracts'
import { DEFAULT_CODEX_BROKER_INPUT_POLICY } from 'spaces-runtime-contracts'

import { createAntigravityAcpDriver } from '../../../harness/harness-broker/src/drivers/antigravity-acp/driver'
import { createAntigravityHrcptyDriver } from '../../../harness/harness-broker/src/drivers/antigravity-cli-hrcpty/driver'
import { createDefaultClaudeCodeHrcptyDriver } from '../../../harness/harness-broker/src/drivers/claude-code-hrcpty/driver'
import { createDefaultClaudeCodeTmuxDriver } from '../../../harness/harness-broker/src/drivers/claude-code-tmux/driver'
import { createCodexAppServerDriver } from '../../../harness/harness-broker/src/drivers/codex-app-server/driver'
import type { Driver } from '../../../harness/harness-broker/src/drivers/driver'
import { createMuseCliHrcptyDriver } from '../../../harness/harness-broker/src/drivers/muse-cli-hrcpty/driver'
import {
  resolveHrcptyBinary,
  startHrcptySupervisor,
} from '../../../harness/harness-broker/src/testing/hrcpty-supervisor'

export const NOOP_DRIVER_KIND = 'noop-driver'

export type DependencyProbe = { available: boolean; reason: string }

export type PlanContext = {
  repoRoot: string
  tmuxBin: string
  marker: string
  /** Per-run IPC dir the tmux drivers bind their hook sockets under. */
  hookIpcDir: string
  timeoutMs: number
}

export type RowPlan = {
  driver: Driver
  startRequest: InvocationStartRequest
  runtime?: InvocationRuntimeContext | undefined
  dispatchEnv?: Record<string, string> | undefined
  /** Launch priming prompt the seat runs before the first matrix cell. */
  primingPrompt?: string | undefined
  compile?: Record<string, unknown> | undefined
  cleanup: () => Promise<void>
}

export type RowRecipe = {
  kind: string
  /** Additional harness variant of an existing registered driver. */
  driverKind?: string | undefined
  probe: () => DependencyProbe
  plan: (ctx: PlanContext) => Promise<RowPlan>
}

// ---------------------------------------------------------------------------
// Driver construction — the registry the rows are derived from
// ---------------------------------------------------------------------------

/**
 * The driver kinds selected by the v2 matrix request shapes. `noop-driver` is
 * deliberately absent: it is not a real harness and the contract excludes it.
 */
export function buildMatrixDrivers(hookIpcDir: string): Driver[] {
  return [
    createAntigravityAcpDriver(hookIpcDir),
    createAntigravityHrcptyDriver(hookIpcDir),
    createDefaultClaudeCodeHrcptyDriver(hookIpcDir),
    createDefaultClaudeCodeTmuxDriver(hookIpcDir),
    createCodexAppServerDriver(),
    createMuseCliHrcptyDriver(hookIpcDir),
  ]
}

// ---------------------------------------------------------------------------
// Dependency probes — a miss is a row FAILURE, never a skip
// ---------------------------------------------------------------------------

function firstExisting(candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.length > 0 && existsSync(candidate)) return candidate
  }
  return undefined
}

function onPath(bin: string): string | undefined {
  const found = Bun.which(bin)
  return found !== null && found.length > 0 && existsSync(found) ? found : undefined
}

export function resolveTmuxBin(): string {
  return (
    firstExisting([
      process.env['TMUX_BIN'],
      '/opt/homebrew/bin/tmux',
      '/usr/local/bin/tmux',
      '/usr/bin/tmux',
    ]) ?? 'tmux'
  )
}

export function resolveClaudeBin(): string | undefined {
  return (
    firstExisting([
      process.env['ASP_CLAUDE_PATH'],
      join(homedir(), '.local/bin/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ]) ?? onPath('claude')
  )
}

function nvmCandidates(bin: string): string[] {
  const versionsDir = join(homedir(), '.nvm/versions/node')
  if (!existsSync(versionsDir)) return []
  try {
    return readdirSync(versionsDir)
      .sort()
      .reverse()
      .map((v) => join(versionsDir, v, 'bin', bin))
  } catch {
    return []
  }
}

export function resolveCodexBin(): string | undefined {
  return (
    firstExisting([
      process.env['ASP_CODEX_PATH'],
      join(homedir(), '.local/bin/codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      ...nvmCandidates('codex'),
      join(homedir(), '.volta/bin/codex'),
      join(homedir(), '.asdf/shims/codex'),
    ]) ?? onPath('codex')
  )
}

function tmuxProbe(): DependencyProbe | undefined {
  const tmux = resolveTmuxBin()
  if (tmux === 'tmux' && onPath('tmux') === undefined) {
    return { available: false, reason: 'tmux binary not found (set TMUX_BIN)' }
  }
  return undefined
}

function hrcptyProbe(): DependencyProbe | undefined {
  const binary = resolveHrcptyBinary()
  if (binary === undefined) {
    return { available: false, reason: 'hrc-pty binary not found (set HRC_PTY_BIN)' }
  }
  // hrc-pty's spawn refuses without the entry (§4.7); name it here instead.
  const terminfo = Bun.spawnSync(['/usr/bin/infocmp', 'xterm-ghostty'], {
    env: { HOME: homedir(), TERMINFO_DIRS: `${join(homedir(), '.terminfo')}:` },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if (terminfo.exitCode !== 0) {
    return { available: false, reason: 'xterm-ghostty terminfo missing from ~/.terminfo' }
  }
  return undefined
}

function authProbe(path: string, label: string): DependencyProbe | undefined {
  return existsSync(path)
    ? undefined
    : { available: false, reason: `${label} auth not present at ${path}` }
}

// ---------------------------------------------------------------------------
// Hermetic fixture agent — one shape for every compiled row
// ---------------------------------------------------------------------------

type Fixture = { agentRoot: string; projectRoot: string; aspHome: string; cleanup: () => void }

function localRegistryRepo(projectRoot: string): string | undefined {
  return [
    process.env['ASP_REGISTRY'],
    process.env['ASP_HOME'] !== undefined ? join(process.env['ASP_HOME'], 'repo') : undefined,
    join(resolve(projectRoot, '..'), 'var', 'spaces-repo', 'repo'),
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .find((candidate) => existsSync(join(candidate, 'spaces', 'defaults', 'space.toml')))
}

function createFixture(kind: string, agentName: string, repoRoot: string): Fixture {
  // realpath the tmp base: on macOS the per-user tmpdir lives under the `/var`
  // -> `/private/var` symlink, and a harness that canonicalizes its cwd (codex
  // does) then fails to match the compiler-written
  // `[projects."<non-canonical path>"] trust_level = "trusted"` key and blocks
  // on an interactive directory-trust prompt. Canonicalizing here keeps the row
  // testing the DRIVER rather than macOS symlink resolution.
  const base = realpathSync(mkdtempSync(join(tmpdir(), `admission-matrix-${kind}-`)))
  const agentRoot = join(base, 'agents', agentName)
  const projectRoot = join(base, 'project')
  const aspHome = join(base, 'asp-home')
  const skillDir = join(agentRoot, 'skills', 'admission-matrix-skill')
  mkdirSync(skillDir, { recursive: true })
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(aspHome, { recursive: true })
  const provisioning =
    kind === 'antigravity-acp'
      ? '\n[provisioning]\nharness = "antigravity"\nmodel = "gemini-4-neon"\nyolo = true\n'
      : kind.startsWith('claude-code')
        ? // Every standing Claude seat bypasses permissions. Auto mode opens offers
          // over the input box, which hold the send under test.
          '\n[provisioning]\nyolo = true\n'
        : ''
  writeFileSync(
    join(agentRoot, 'agent-profile.toml'),
    `version = 4\n\n[spaces]\nbase = []\n${provisioning}`,
    'utf8'
  )
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: admission-matrix-skill\ndescription: Admission conformance matrix fixture skill.\n---\n\nAdmission matrix skill loaded.\n',
    'utf8'
  )
  const repoLink = join(aspHome, 'repo')
  const source = localRegistryRepo(repoRoot)
  if (source !== undefined && !existsSync(repoLink)) symlinkSync(source, repoLink, 'dir')
  return {
    agentRoot,
    projectRoot,
    aspHome,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  }
}

// ---------------------------------------------------------------------------
// Compile requests — one parameterized builder, one `requested` block per row
// ---------------------------------------------------------------------------

const REQUESTED: Record<string, RuntimeCompileRequest['requested']> = {
  'antigravity-acp': {
    harness: 'antigravity',
    modelProvider: 'google',
    model: 'gemini-4-neon',
    reasoningEffort: 'low',
    presentation: false,
  },
  'antigravity-cli-hrcpty': {
    harness: 'antigravity-hrcpty',
    modelProvider: 'google',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
    presentation: true,
  },
  'codex-hrcpty': {
    harness: 'codex-hrcpty',
    modelProvider: 'openai-codex',
    model: 'gpt-5.6-terra',
    reasoningEffort: 'medium',
    presentation: true,
  },
  'claude-code-hrcpty': {
    harness: 'claude-hrcpty',
    modelProvider: 'anthropic',
    model: 'sonnet',
    presentation: true,
  },
  'claude-code-tmux': {
    harness: 'claude',
    modelProvider: 'anthropic',
    model: 'sonnet',
    presentation: true,
  },
  'codex-app-server': {
    harness: 'codex',
    modelProvider: 'openai-codex',
    model: 'gpt-5.6-terra',
    reasoningEffort: 'medium',
    presentation: false,
  },
  'muse-cli-hrcpty': {
    harness: 'muse-hrcpty',
    modelProvider: 'meta',
    model: 'muse-wonder-1.0',
    reasoningEffort: 'low',
    presentation: true,
  },
}

function allowPermissionPolicy(): BrokerPermissionPolicy {
  return {
    mode: 'allow',
    audit: true,
    provenance: {
      source: 'test',
      requestId: 'request_admission_matrix',
      createdAt: new Date().toISOString(),
    },
  } as BrokerPermissionPolicy
}

function identity(namespace: string, marker: string): RuntimeCompileRequest['identity'] {
  const suffix = `${namespace}_${marker}`.replaceAll(/[^a-zA-Z0-9_-]/g, '_')
  return {
    requestId: `request_${suffix}`,
    operationId: `operation_${suffix}`,
    hostSessionId: `host_${suffix}`,
    generation: 1,
    runtimeId: `runtime_${suffix}`,
    invocationId: `inv_${suffix}`,
    initialInputId: `input_${suffix}`,
    runId: `run_${suffix}`,
    traceId: `trace_${suffix}`,
    idempotencyKey: suffix,
  } as RuntimeCompileRequest['identity']
}

function compileRequest(input: {
  kind: string
  fixture: Fixture
  agentName: string
  marker: string
  prompt: string
  timeoutMs: number
}): RuntimeCompileRequest {
  const ns = `admission_matrix_${input.kind.replace(/-/g, '_')}`
  const requestIdentity = identity(ns, input.marker)
  const requested = REQUESTED[input.kind]
  if (requested === undefined) throw new Error(`no compile recipe for driver kind ${input.kind}`)
  const headless = requested.presentation !== true
  const scopeRef = `agent:${input.agentName}:project:agent-spaces:task:T-07860`
  return {
    schemaVersion: 'agent-runtime-compile-request/v2',
    agent: { id: input.agentName },
    identity: requestIdentity,
    placement: {
      agentRoot: input.fixture.agentRoot,
      projectRoot: input.fixture.projectRoot,
      cwd: input.fixture.projectRoot,
      runMode: 'task',
      bundle: {
        kind: 'agent-project',
        agentName: input.agentName,
        projectRoot: input.fixture.projectRoot,
      },
      correlation: {
        sessionRef: { scopeRef, laneRef: 'main' },
        hostSessionId: requestIdentity.hostSessionId,
      },
    } as RuntimeCompileRequest['placement'],
    requested,
    materialization: {
      initialPrompt: input.prompt,
      attachments: [],
      taskContext: {
        taskId: 'T-07860',
        phase: 'admission-matrix',
        role: 'conformance',
        requiredEvidenceKinds: ['contract-artifacts'],
        hintsText: `admission conformance matrix ${input.kind} row`,
      },
    },
    hrcPolicy: {
      permissionPolicy: allowPermissionPolicy(),
      inputPolicy: DEFAULT_CODEX_BROKER_INPUT_POLICY,
      exposurePolicy: headless
        ? { mode: 'none' }
        : {
            mode: 'broker-reports-target',
            targetKind: input.kind.endsWith('-hrcpty') ? 'hrcpty-socket' : 'tmux-session',
          },
      resourceLimits: { startupTimeoutMs: input.timeoutMs, turnTimeoutMs: input.timeoutMs },
      observability: { traceId: requestIdentity.traceId },
      capabilityPolicy: { allowDegrade: false, requireBrokerDefaultForCodexHeadless: true },
    },
    correlation: {
      requestId: requestIdentity.requestId,
      operationId: requestIdentity.operationId,
      hostSessionId: requestIdentity.hostSessionId,
      generation: requestIdentity.generation,
      runtimeId: requestIdentity.runtimeId,
      runId: requestIdentity.runId,
      invocationId: requestIdentity.invocationId,
      traceId: requestIdentity.traceId,
      appId: 'agent-spaces',
      appSessionKey: `${ns}-${input.marker}`,
      scopeRef,
      laneRef: 'main',
    },
  }
}

const compilerRuntime = {
  getHarnessAdapter: (harnessId: string) =>
    harnessRegistry.getOrThrow(harnessId as Parameters<typeof harnessRegistry.getOrThrow>[0]),
  detectAgentLocalComponents,
  planPlacementRuntime,
  prepareAgentToolRuntime,
  prepareCodexRuntimeHome,
}

async function compileProfile(
  kind: string,
  fixture: Fixture,
  request: RuntimeCompileRequest
): Promise<CompiledExecution> {
  // raspd alone compiles these; the TypeScript compiler has no arm for them.
  if (['antigravity-cli-hrcpty', 'antigravity-acp', 'muse-cli-hrcpty'].includes(kind)) {
    const socketPath =
      process.env['HRC_ASPD_SOCKET'] ?? join(homedir(), 'praesidium/var/aspd/run/aspd.sock')
    const client = await AspcUnixClient.connect({
      socketPath,
      clientInfo: { name: 'admission-matrix', version: '2' },
    })
    try {
      const response = await client.compileHarnessInvocation({
        aspHome: fixture.aspHome,
        compileRequest: request,
      })
      if (!response.ok) {
        throw new Error(`raspd compile failed for ${kind}: ${JSON.stringify(response.diagnostics)}`)
      }
      if (response.plan.execution.driver !== kind) {
        throw new Error(`compile emitted ${response.plan.execution.driver}, expected ${kind}`)
      }
      return response.plan.execution
    } finally {
      await client.close()
    }
  }
  const { createAgentSpacesClient } = await import('../../../compiler/agent-spaces/src/index.js')
  const client = createAgentSpacesClient({ aspHome: fixture.aspHome, runtime: compilerRuntime })
  const response = await client.compileRuntimePlan(request)
  if (!response.ok) {
    throw new Error(
      `compileRuntimePlan failed for ${kind}: ${JSON.stringify(response.diagnostics)}`
    )
  }
  if (response.plan.execution.driver !== kind) {
    throw new Error(`compile emitted ${response.plan.execution.driver}, expected ${kind}`)
  }
  return response.plan.execution
}

// ---------------------------------------------------------------------------
// tmux pane allocation
// ---------------------------------------------------------------------------

function runTmux(bin: string, argv: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0
        ? resolvePromise(stdout)
        : reject(new Error(`tmux ${argv.join(' ')} exited ${code}: ${stderr}`))
    )
  })
}

let paneCounter = 0

async function allocatePaneLease(input: {
  tmuxBin: string
  socketPath: string
  sessionName: string
}): Promise<NonNullable<InvocationRuntimeContext['terminalSurface']>> {
  const output = await runTmux(input.tmuxBin, [
    '-S',
    input.socketPath,
    'new-session',
    '-d',
    '-s',
    input.sessionName,
    '-P',
    '-F',
    '#{session_id}\t#{window_id}\t#{pane_id}\t#{window_name}',
  ])
  const line = output
    .trim()
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0)
  const [sessionId, windowId, paneId, windowName] = line?.split('\t') ?? []
  if (
    sessionId === undefined ||
    sessionId.length === 0 ||
    windowId === undefined ||
    windowId.length === 0 ||
    paneId === undefined ||
    paneId.length === 0
  ) {
    throw new Error(`tmux new-session returned malformed pane identity: ${JSON.stringify(line)}`)
  }
  return {
    kind: 'tmux-pane',
    ownership: 'hrc',
    socketPath: input.socketPath,
    sessionId,
    windowId,
    paneId,
    sessionName: input.sessionName,
    windowName: windowName ?? '',
    allowedOps: {
      inspect: true,
      sendInput: true,
      sendInterrupt: true,
      capture: true,
      resize: false,
    },
  }
}

async function allocatePane(
  ctx: PlanContext,
  kind: string
): Promise<{ runtime: InvocationRuntimeContext; cleanup: () => Promise<void> }> {
  // Short by construction: a tmux server socket and its derived pane/launch
  // artifact paths must fit the ~104-byte sockaddr_un budget, which the macOS
  // per-user tmpdir alone already eats most of.
  paneCounter += 1
  const socketPath = join('/tmp', `amt-${process.pid}-${paneCounter}.sock`)
  await runTmux(ctx.tmuxBin, ['-S', socketPath, 'start-server'])
  const lease = await allocatePaneLease({
    tmuxBin: ctx.tmuxBin,
    socketPath,
    sessionName: `am-${kind}-${ctx.marker}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60),
  })
  // Only meaningful once a session exists: `start-server` on an empty server
  // exits immediately, so these must follow pane allocation.
  await runTmux(ctx.tmuxBin, ['-S', socketPath, 'set-option', '-g', 'exit-empty', 'off'])
  await runTmux(ctx.tmuxBin, ['-S', socketPath, 'set-option', '-g', 'remain-on-exit', 'on'])
  return {
    runtime: { terminalSurface: lease },
    cleanup: async () => {
      await runTmux(ctx.tmuxBin, ['-S', socketPath, 'kill-server']).catch(() => undefined)
    },
  }
}

// ---------------------------------------------------------------------------
// hrcpty supervisor allocation
// ---------------------------------------------------------------------------

let supervisorCounter = 0

/**
 * A real `hrc-pty serve` in rusthrc's place: socket and attach token in one
 * short directory, the lease the dispatch carries. Never a tmux pane.
 */
async function allocateSupervisor(
  ctx: PlanContext
): Promise<{ runtime: InvocationRuntimeContext; cleanup: () => Promise<void> }> {
  const binary = resolveHrcptyBinary()
  if (binary === undefined) throw new Error('hrc-pty binary not found (set HRC_PTY_BIN)')
  supervisorCounter += 1
  const supervisor = await startHrcptySupervisor({
    binary,
    dir: join('/tmp', `amp-${process.pid}-${supervisorCounter}`),
    runtimeId: `runtime_admission_matrix_${ctx.marker}`,
  })
  return {
    runtime: { terminalSurface: supervisor.lease },
    cleanup: async () => {
      await supervisor.shutdown()
      rmSync(dirname(supervisor.socketPath), { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

function exportCodexPath(): void {
  const codex = resolveCodexBin()
  if (codex === undefined) return
  process.env['ASP_CODEX_PATH'] = codex
  process.env['ASP_CODEX_SKIP_COMMON_PATHS'] = '1'
}

/** Priming prompt every seat runs at launch: cheap, deterministic, tool-free. */
export const PRIMING_PROMPT = 'Reply with exactly READY and nothing else. Do not use any tools.'

function compiledRecipe(input: {
  kind: string
  /** The registered driver a harness-variant row runs (defaults to `kind`). */
  driverKind?: string | undefined
  agentName: string
  /** The terminal the row's dispatch leases: a tmux pane, an hrc-pty supervisor, or none. */
  terminal: 'tmux-pane' | 'hrcpty' | 'none'
  probe: () => DependencyProbe
  driver: (hookIpcDir: string, controlDir: string) => Driver
  /**
   * Point the compiler at the binary the probe resolved. `codex` is
   * frequently absent from a headless agent's PATH (version-manager installs),
   * and the compiler reads these env keys — so a row that probed a real binary
   * must hand that same path to the compile, or the compiled launch is a
   * different binary than the one the row claims to be testing.
   */
  prepareEnv?: () => void
}): RowRecipe {
  return {
    kind: input.kind,
    ...(input.driverKind !== undefined ? { driverKind: input.driverKind } : {}),
    probe: input.probe,
    plan: async (ctx) => {
      input.prepareEnv?.()
      const fixture = createFixture(input.kind, input.agentName, ctx.repoRoot)
      const cleanups: Array<() => Promise<void> | void> = [fixture.cleanup]
      try {
        const profile = await compileProfile(
          input.driverKind ?? input.kind,
          fixture,
          compileRequest({
            kind: input.kind,
            fixture,
            agentName: input.agentName,
            marker: ctx.marker,
            prompt: PRIMING_PROMPT,
            timeoutMs: ctx.timeoutMs,
          })
        )
        let runtime: InvocationRuntimeContext | undefined
        if (input.terminal !== 'none') {
          const surface =
            input.terminal === 'hrcpty'
              ? await allocateSupervisor(ctx)
              : await allocatePane(ctx, input.kind)
          runtime = surface.runtime
          cleanups.push(surface.cleanup)
        }
        return {
          driver: input.driver(ctx.hookIpcDir, join(ctx.hookIpcDir, 'control')),
          startRequest: profile.dispatchRequest.startRequest,
          runtime,
          primingPrompt: PRIMING_PROMPT,
          compile: {
            profileHash: profile.profile.profileHash,
            startRequestHash: profile.profile.startRequestHash,
          },
          cleanup: async () => {
            for (const fn of cleanups.reverse()) await fn()
          },
        }
      } catch (error) {
        for (const fn of cleanups.reverse()) await fn()
        throw error
      }
    },
  }
}

function antigravityProbe(): DependencyProbe {
  const agy = onPath('agy')
  if (agy === undefined) return { available: false, reason: 'agy binary not found on PATH' }
  const auth = Bun.spawnSync(
    ['/usr/bin/security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
    { stdout: 'ignore', stderr: 'ignore' }
  )
  if (auth.exitCode !== 0)
    return { available: false, reason: 'Antigravity sign-in keychain item not found' }
  return { available: true, reason: `real agy at ${agy}` }
}

export const ROW_RECIPES: Record<string, RowRecipe> = {
  'antigravity-acp': compiledRecipe({
    kind: 'antigravity-acp',
    agentName: 'admission-antigravity-acp',
    terminal: 'none',
    driver: (hookIpcDir) => createAntigravityAcpDriver(hookIpcDir),
    probe: antigravityProbe,
  }),
  'antigravity-cli-hrcpty': compiledRecipe({
    kind: 'antigravity-cli-hrcpty',
    agentName: 'admission-antigravity',
    terminal: 'hrcpty',
    driver: (hookIpcDir) => createAntigravityHrcptyDriver(hookIpcDir),
    probe: () => {
      const agy = antigravityProbe()
      if (!agy.available) return agy
      return (
        hrcptyProbe() ?? {
          available: true,
          reason: `${agy.reason}, hrc-pty at ${resolveHrcptyBinary()}`,
        }
      )
    },
  }),
  'muse-cli-hrcpty': compiledRecipe({
    kind: 'muse-cli-hrcpty',
    agentName: 'admission-muse',
    terminal: 'hrcpty',
    driver: (hookIpcDir) => createMuseCliHrcptyDriver(hookIpcDir),
    probe: () => {
      const muse = firstExisting([process.env['ASP_MUSE_PATH']]) ?? onPath('muse')
      if (muse === undefined)
        return { available: false, reason: 'muse binary not found (set ASP_MUSE_PATH)' }
      return (
        authProbe(join(homedir(), '.config/muse/auth.json'), 'muse') ??
        hrcptyProbe() ?? {
          available: true,
          reason: `real muse at ${muse}, hrc-pty at ${resolveHrcptyBinary()}`,
        }
      )
    },
  }),
  // T-12166: the codex-app-server driver on an hrc-pty lease; no TUI until attach.
  'codex-hrcpty': compiledRecipe({
    kind: 'codex-hrcpty',
    driverKind: 'codex-app-server',
    agentName: 'curly',
    terminal: 'hrcpty',
    prepareEnv: exportCodexPath,
    driver: () => createCodexAppServerDriver(),
    probe: () => {
      const codex = resolveCodexBin()
      if (codex === undefined)
        return { available: false, reason: 'codex binary not found (set ASP_CODEX_PATH)' }
      const auth = authProbe(join(homedir(), '.codex', 'auth.json'), 'codex')
      if (auth !== undefined) return auth
      const hrcpty = hrcptyProbe()
      if (hrcpty !== undefined) return hrcpty
      return {
        available: true,
        reason: `real codex at ${codex}, hrc-pty at ${resolveHrcptyBinary()}`,
      }
    },
  }),
  'claude-code-hrcpty': compiledRecipe({
    kind: 'claude-code-hrcpty',
    agentName: 'curly',
    terminal: 'hrcpty',
    driver: (hookIpcDir) => createDefaultClaudeCodeHrcptyDriver(hookIpcDir),
    probe: () => {
      const claude = resolveClaudeBin()
      if (claude === undefined)
        return { available: false, reason: 'claude binary not found (set ASP_CLAUDE_PATH)' }
      const hrcpty = hrcptyProbe()
      if (hrcpty !== undefined) return hrcpty
      return {
        available: true,
        reason: `real claude at ${claude}, hrc-pty at ${resolveHrcptyBinary()}`,
      }
    },
  }),
  'claude-code-tmux': compiledRecipe({
    kind: 'claude-code-tmux',
    agentName: 'curly',
    terminal: 'tmux-pane',
    driver: (hookIpcDir) => createDefaultClaudeCodeTmuxDriver(hookIpcDir),
    probe: () => {
      const claude = resolveClaudeBin()
      if (claude === undefined)
        return { available: false, reason: 'claude binary not found (set ASP_CLAUDE_PATH)' }
      const tmux = tmuxProbe()
      if (tmux !== undefined) return tmux
      return { available: true, reason: `real claude at ${claude}` }
    },
  }),
  'codex-app-server': compiledRecipe({
    kind: 'codex-app-server',
    agentName: 'curly',
    terminal: 'none',
    prepareEnv: exportCodexPath,
    driver: () => createCodexAppServerDriver(),
    probe: () => {
      const codex = resolveCodexBin()
      if (codex === undefined)
        return { available: false, reason: 'codex binary not found (set ASP_CODEX_PATH)' }
      const auth = authProbe(join(homedir(), '.codex', 'auth.json'), 'codex')
      if (auth !== undefined) return auth
      return { available: true, reason: `real codex at ${codex}` }
    },
  }),
}
