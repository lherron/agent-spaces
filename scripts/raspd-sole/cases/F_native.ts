/**
 * Cases T-13048 adds for rows made native in slice 2 that T-13008 left
 * without a case for one of their parts: a SOUL.md and a compile-side
 * asp-targets.toml with non-UTF-8 bytes, and the harness version probe dying
 * by a signal or failing to spawn (the rig's claude stand-in, swapped for the
 * case and restored after it).
 */
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Ctx, ProbeCase } from '../ctx.ts'

const PROFILE = 'version = 4\n\n[spaces]\nbase = ["space:pm-dev@dev"]\n'
const LATIN1 = (text: string) =>
  Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(`\n${text}`)])

function inspectFor(c: Ctx, agent: string) {
  const p = c.base('inspect:claude:preview')
  const old = p.context.agentId
  p.context.agentId = agent
  p.context.agentRoot = join(c.stage.agentsRoot, agent)
  const swap = (s: string) => s.split(`agent:${old}:`).join(`agent:${agent}:`)
  const sr = p.preparationCorrelation?.sessionRef
  if (sr?.scopeRef) sr.scopeRef = swap(sr.scopeRef)
  if (p.dispatchEnv)
    for (const k of Object.keys(p.dispatchEnv))
      if (typeof p.dispatchEnv[k] === 'string') p.dispatchEnv[k] = swap(p.dispatchEnv[k])
  return p
}

function soulLatin1(c: Ctx) {
  const root = c.agent('p-su-latin1', PROFILE)
  writeFileSync(join(root, 'SOUL.md'), LATIN1('# p-su-latin1\n\nProbe agent.\n'))
}

/** The rig's claude stand-in (rig.ts stubs), swapped for one probe case. */
const stub = (c: Ctx) => join(c.stage.base, '..', 'bin', 'claude')
function probeCase(id: string, reason: string, condition: string, swap: (path: string) => void) {
  return {
    reason,
    id,
    method: 'aspc.observeRuntimeCapability',
    condition,
    setup: (c: Ctx) => {
      mkdirSync(c.dir, { recursive: true })
      copyFileSync(stub(c), join(c.dir, 'claude.orig'))
      rmSync(stub(c), { force: true })
      swap(stub(c))
    },
    teardown: (c: Ctx) => {
      rmSync(stub(c), { force: true })
      copyFileSync(join(c.dir, 'claude.orig'), stub(c))
      chmodSync(stub(c), 0o755)
    },
    params: (c: Ctx) => c.base('capability:claude'),
  } satisfies ProbeCase
}

const cases: ProbeCase[] = [
  {
    reason: 'unsupported_model',
    id: 'model_family--codex-sol',
    method: 'aspc.compileHarnessInvocation',
    condition: 'headless Codex compile resolves the sol family to a concrete model',
    params: (c) => {
      const p = c.base('compile:codex-app-server:birth')
      p.compileRequest.requested = { ...p.compileRequest.requested, model: 'sol' }
      return p
    },
  },
  ...(
    [
      ['opus', 'codex-hrcpty', 'opus'],
      ['gpt-6.2-sol', 'claude-hrcpty', 'gpt-6.2-sol'],
      ['opus-1m', 'codex-hrcpty', 'opus[1m]'],
    ] as const
  ).map(([id, harness, model]) => ({
    reason: 'unsupported_model',
    id: `unsupported_model--inspect-${id}`,
    method: 'aspc.inspectRuntimePlacement',
    condition: `agent-profile model ${model} is unsupported by ${harness}`,
    setup: (c: Ctx) =>
      c.agent(
        'p-inspect-model',
        `${PROFILE}\n[provisioning]\nharness = "${harness}"\nmodel = "${model}"\n`
      ),
    params: (c: Ctx) => {
      const p = inspectFor(c, 'p-inspect-model')
      delete p.context.provisionDirectives
      return p
    },
  })),
  {
    reason: 'configured_context_mismatch',
    id: 'configured_context_mismatch--inspect',
    method: 'aspc.inspectRuntimePlacement',
    condition: "agentRoot's basename differs from context.agentId",
    setup: (c) => c.agent('p-inspect-other', PROFILE),
    params: (c) => {
      const p = c.base('inspect:claude:preview')
      p.context.agentRoot = join(c.stage.agentsRoot, 'p-inspect-other')
      return p
    },
  },
  {
    reason: 'project_targets_invalid',
    id: 'project_targets_invalid--inspect-cwd',
    method: 'aspc.inspectRuntimePlacement',
    condition: 'project mode none: the inspection compile reads invalid targets from cwd',
    setup: (c) =>
      c.write(
        join(c.stage.projectRoot, 'project-agents.toml'),
        'schema = 2\n[targets.pathmark-dev]\npriming = "a"\npriming_append = "b"\n'
      ),
    params: (c) => {
      const p = c.base('inspect:claude:preview')
      p.context.project = { mode: 'none' }
      return p
    },
  },
  {
    reason: 'source_read_unavailable',
    id: 'source_read_unavailable--inspect-cwd',
    method: 'aspc.inspectRuntimePlacement',
    condition: 'project mode none: the inspection compile cannot read the targets file in cwd',
    setup: (c) => {
      const manifest = join(c.stage.projectRoot, 'project-agents.toml')
      c.write(manifest, 'schema = 2\n')
      chmodSync(manifest, 0)
    },
    params: (c) => {
      const p = c.base('inspect:claude:preview')
      p.context.project = { mode: 'none' }
      return p
    },
  },
  {
    reason: 'priming_file_unreadable',
    id: 'priming_file_unreadable--inspect-latin1',
    method: 'aspc.inspectRuntimePlacement',
    condition: 'inspect a profile whose priming_file contains a non-UTF-8 byte',
    setup: (c) => {
      const root = c.agent('p-inspect-priming', 'version = 4\npriming_file = "priming.txt"\n')
      writeFileSync(join(root, 'priming.txt'), LATIN1('Priming'))
    },
    params: (c) => inspectFor(c, 'p-inspect-priming'),
  },
  {
    reason: 'soul_unreadable',
    id: 'soul_unreadable--latin1',
    method: 'aspc.compileHarnessInvocation',
    condition: 'SOUL.md contains a non-UTF-8 byte (Latin-1 0xE9); compile',
    setup: soulLatin1,
    params: (c) => c.compileFor('p-su-latin1'),
  },
  {
    reason: 'soul_unreadable',
    id: 'soul_unreadable--latin1-inspect',
    method: 'aspc.inspectRuntimePlacement',
    condition: 'SOUL.md contains a non-UTF-8 byte (Latin-1 0xE9); inspect',
    setup: soulLatin1,
    params: (c) => inspectFor(c, 'p-su-latin1'),
  },
  {
    reason: 'targets_unreadable',
    id: 'targets_unreadable--compile-latin1',
    method: 'aspc.compileHarnessInvocation',
    condition: 'the project asp-targets.toml contains a non-UTF-8 byte (Latin-1 0xE9); compile',
    setup: (c) => {
      writeFileSync(
        join(c.stage.projectRoot, 'asp-targets.toml'),
        LATIN1('schema = 2\n\n[targets.pathmark-dev]\ncompose = ["space:pm-dev@dev"]\n')
      )
    },
    params: (c) => c.compileFor('pathmark-dev'),
  },
  probeCase(
    'capability_probe_signaled--sigkill',
    'capability_probe_signaled',
    'claude --version dies by SIGKILL',
    (path) => writeFileSync(path, '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 })
  ),
  probeCase(
    'capability_probe_signaled--sigterm-stderr',
    'capability_probe_signaled',
    'claude --version writes stderr, then dies by SIGTERM',
    (path) => writeFileSync(path, '#!/bin/sh\necho dying >&2\nkill -TERM $$\n', { mode: 0o755 })
  ),
  probeCase(
    'capability_probe_spawn_failed--eacces',
    'capability_probe_spawn_failed',
    'the claude override is not executable (EACCES)',
    (path) => writeFileSync(path, 'echo 2.1.0\n', { mode: 0o644 })
  ),
  probeCase(
    'capability_probe_spawn_failed--enoexec',
    'capability_probe_spawn_failed',
    'the claude override is executable but no known format (ENOEXEC)',
    (path) => writeFileSync(path, Buffer.from([0x67, 0x00, 0x01, 0x02]), { mode: 0o755 })
  ),
  probeCase(
    'capability_probe_spawn_failed--enoent',
    'capability_probe_spawn_failed',
    'the claude override names no file (ENOENT)',
    () => {}
  ),
]

export default cases
