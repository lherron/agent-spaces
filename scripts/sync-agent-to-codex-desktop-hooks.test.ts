/**
 * The desktop hook half of the Codex overlay (campaign P-00502 leg D, reworked
 * by T-08594 for self-join).
 *
 * These cases exist because the failure they guard is silent in every direction
 * that matters. The generated hooks are strings produced by a template inside
 * another template: a mis-escaped interpolation still WRITES a file, Codex still
 * runs it, and the only symptom is a hook that quietly does nothing in front of
 * a turn. So each case runs the REAL generated script through node with a real
 * hook payload, rather than asserting on the source that produced it.
 *
 * The discovery-hook half now lives in
 * sync-agent-to-codex-desktop-self-join.red.test.ts: the hook spawns
 * `harness-broker desktop-join` detached and the broker owns the join. What
 * remains here is the PreToolUse injection against a broker-written scope
 * cache, plus managed hook installation.
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { syncAgentToCodexDefault } from './sync-agent-to-codex-default'

const NATIVE_THREAD_ID = '01a08138-7d09-7e12-b8ba-d82b744d9a1e'
const CANONICAL_SCOPE = 'agent:stella:project:hrc-ios:task:primary-nova'

type Overlay = {
  root: string
  codexHome: string
  preToolUse: string
  discovery: string
  binDir: string
  cacheDir: string
}

/** Materialize the overlay into a throwaway Codex home, hooks and all. */
async function buildOverlay(): Promise<Overlay> {
  const root = await mkdtemp(join(tmpdir(), 'codex-desktop-hooks-'))
  const codexHome = join(root, 'codex-home')
  const agentsRoot = join(root, 'agents')
  const agentRoot = join(agentsRoot, 'stella')
  mkdirSync(agentRoot, { recursive: true })
  writeFileSync(join(agentRoot, 'SOUL.md'), '# Stella\n')
  writeFileSync(
    join(agentRoot, 'agent-profile.toml'),
    ['version = 4', '', '[spaces]', 'base = []', ''].join('\n')
  )
  await syncAgentToCodexDefault({
    agentId: 'stella',
    codexHome,
    aspHome: join(root, 'asp-home'),
    agentsRoot,
    projectRoot: join(root, 'project'),
    apply: true,
    fetchRegistry: false,
    installHooks: true,
  })
  const binDir = join(root, 'bin')
  const cacheDir = join(root, 'cache')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  return {
    root,
    codexHome,
    preToolUse: join(codexHome, '.asp-agent-sync', 'pre-tool-use-praesidium-env.mjs'),
    discovery: join(codexHome, '.asp-agent-sync', 'desktop-registration-discovery.mjs'),
    binDir,
    cacheDir,
  }
}

/**
 * A stand-in for HRC's installed helper.
 *
 * `mode` selects the three answers the overlay must survive: a registration,
 * a daemon that is not there, and a helper that never returns.
 */

function runHook(
  overlay: Overlay,
  script: string,
  payload: object,
  options: { cacheDir?: string; timeoutMs?: number } = {}
): { stdout: string; ms: number } {
  const started = Date.now()
  const result = spawnSync('node', [script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30_000,
    env: {
      ...process.env,
      PATH: `${overlay.binDir}:${process.env['PATH'] ?? ''}`,
      HRC_DESKTOP_CACHE_DIR: options.cacheDir ?? overlay.cacheDir,
      CODEX_HOME: overlay.codexHome,
    },
  })
  return { stdout: result.stdout ?? '', ms: Date.now() - started }
}

function hookContext(stdout: string): string {
  if (stdout.trim().length === 0) return ''
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { additionalContext?: string; updatedInput?: { command?: string } }
  }
  return parsed.hookSpecificOutput?.additionalContext ?? ''
}

function injectedCommand(stdout: string): string {
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { updatedInput?: { command?: string } }
  }
  return parsed.hookSpecificOutput?.updatedInput?.command ?? ''
}

const sessionStart = {
  hook_event_name: 'SessionStart',
  source: 'startup',
  session_id: NATIVE_THREAD_ID,
  transcript_path: `/Users/lherron/.codex/sessions/rollout-${NATIVE_THREAD_ID}.jsonl`,
  cwd: '/Users/lherron/praesidium/clients/hrc-ios',
}

describe('codex desktop registration discovery hook', () => {
  // The HRC-callback discovery contract these tests covered (helper spawn,
  // address cache writes, additionalContext) was deleted by T-08594: the hook
  // now spawns `harness-broker desktop-join` detached and the broker owns the
  // join. Covered in sync-agent-to-codex-desktop-self-join.red.test.ts.
})
describe('codex desktop command env injection', () => {
  test('an established registration supplies the canonical Stella identity', async () => {
    const overlay = await buildOverlay()
    try {
      // The broker (not the hook) writes this file after a successful join;
      // the shape below is the writer/reader contract (desktop-join.ts).
      writeFileSync(
        join(overlay.cacheDir, `${NATIVE_THREAD_ID}.json`),
        JSON.stringify({
          scopeRef: CANONICAL_SCOPE,
          agentId: 'stella',
          projectId: 'hrc-ios',
          slotToken: 'primary-nova',
          laneRef: 'main',
          registrationId: 'participant-registration-test',
          hostIncarnationId: 'host-incarnation:test',
          threadId: NATIVE_THREAD_ID,
          projectRoot: '/Users/lherron/praesidium/clients/hrc-ios',
          updatedAt: new Date().toISOString(),
        })
      )

      const { stdout } = runHook(overlay, overlay.preToolUse, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        session_id: NATIVE_THREAD_ID,
        cwd: sessionStart.cwd,
        tool_input: { command: 'wrkc say T-08296 --to clod -' },
      })
      const command = injectedCommand(stdout)
      expect(command).toContain(`ASP_SCOPE_REF='${CANONICAL_SCOPE}'`)
      expect(command).toContain("ASP_PROJECT='hrc-ios'")
      expect(command).toContain("ASP_TASK_ID='primary-nova'")
      expect(hookContext(stdout)).toContain('HRC registration: established')
    } finally {
      await rm(overlay.root, { recursive: true, force: true })
    }
  })

  test('wrkc and wrkp are injected, closing the allowlist gap that broke replies', async () => {
    const overlay = await buildOverlay()
    try {
      writeFileSync(
        join(overlay.cacheDir, `${NATIVE_THREAD_ID}.json`),
        JSON.stringify({
          scopeRef: CANONICAL_SCOPE,
          agentId: 'stella',
          projectId: 'hrc-ios',
          slotToken: 'primary-nova',
          laneRef: 'main',
        })
      )
      for (const command of [
        'wrkc inbox',
        'wrkp status',
        'wrkq ls',
        'for a in x y; do prae seat get "$a" & done; wait',
        'seat="$(~/.local/bin/prae seat get x)"',
      ]) {
        const { stdout } = runHook(overlay, overlay.preToolUse, {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          session_id: NATIVE_THREAD_ID,
          cwd: sessionStart.cwd,
          tool_input: { command },
        })
        expect({ command, injected: injectedCommand(stdout).includes('ASP_SCOPE_REF=') }).toEqual({
          command,
          injected: true,
        })
      }
      // Other commands inherit only the attribution hint.
      const other = runHook(overlay, overlay.preToolUse, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        session_id: NATIVE_THREAD_ID,
        cwd: sessionStart.cwd,
        tool_input: { command: 'ls -la hrc-runtime' },
      })
      expect(injectedCommand(other.stdout)).toBe(
        "export ASP_HANDLE='stella@hrc-ios:primary-nova'\nls -la hrc-runtime"
      )
      // Codex drops updatedInput that comes without permissionDecision allow.
      expect(JSON.parse(other.stdout).hookSpecificOutput.permissionDecision).toBe('allow')
    } finally {
      await rm(overlay.root, { recursive: true, force: true })
    }
  })

  test('prae is injected and carries the joined runtime id it needs to name its caller', async () => {
    // prae refuses a caller without HRC_RUNTIME_ID (unknown_caller). The joiner
    // records the runtime HRC attached in the thread's join.json; the hook
    // exports it only while that file says `joined`.
    const overlay = await buildOverlay()
    try {
      writeFileSync(
        join(overlay.cacheDir, `${NATIVE_THREAD_ID}.json`),
        JSON.stringify({
          scopeRef: CANONICAL_SCOPE,
          agentId: 'stella',
          projectId: 'hrc-ios',
          slotToken: 'primary-nova',
          laneRef: 'main',
        })
      )
      const toolCall = {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        session_id: NATIVE_THREAD_ID,
        cwd: sessionStart.cwd,
        tool_input: { command: 'prae room mail find --to me' },
      }
      const unjoined = injectedCommand(runHook(overlay, overlay.preToolUse, toolCall).stdout)
      expect(unjoined).toContain(`HRC_SESSION_REF='${CANONICAL_SCOPE}/lane:main'`)
      expect(unjoined).not.toContain('HRC_RUNTIME_ID=')

      const threadDir = join(overlay.codexHome, 'hrc-desktop', NATIVE_THREAD_ID)
      mkdirSync(threadDir, { recursive: true })
      writeFileSync(
        join(threadDir, 'join.json'),
        JSON.stringify({ phase: 'joining', runtimeId: 'rt-not-yet' })
      )
      const joining = injectedCommand(runHook(overlay, overlay.preToolUse, toolCall).stdout)
      expect(joining).not.toContain('HRC_RUNTIME_ID=')

      writeFileSync(
        join(threadDir, 'join.json'),
        JSON.stringify({ phase: 'joined', runtimeId: 'rt-joined-1', scopeRef: CANONICAL_SCOPE })
      )
      const joined = injectedCommand(runHook(overlay, overlay.preToolUse, toolCall).stdout)
      expect(joined).toContain("ASP_HANDLE='stella@hrc-ios:primary-nova'")
      expect(joined).toContain("HRC_RUNTIME_ID='rt-joined-1'")
    } finally {
      await rm(overlay.root, { recursive: true, force: true })
    }
  })

  test('mid-thread switch: a command started pending keeps its address, the next one is registered', async () => {
    // Contract (docs/codex-desktop-join.md, "Mail across the switch"): the
    // address is fixed per command when it starts. A `wrkc say --wait` begun
    // during pending waits as codex-<id> and consumes the reply sent there
    // (incident EN-21812, consumed_by_wait); every command after the joiner
    // writes the cache uses the registered address. Nothing is re-addressed.
    const overlay = await buildOverlay()
    try {
      const toolCall = (command: string) => ({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        session_id: NATIVE_THREAD_ID,
        cwd: sessionStart.cwd,
        tool_input: { command },
      })
      const pending = runHook(overlay, overlay.preToolUse, toolCall('wrkc say mable --wait -'))
      expect(injectedCommand(pending.stdout)).toContain(`ASP_TASK_ID='codex-${NATIVE_THREAD_ID}'`)
      expect(injectedCommand(pending.stdout)).not.toContain('primary-nova')
      expect(hookContext(pending.stdout)).toContain('HRC registration: pending')

      // The joiner reaches `joined` and writes the address cache.
      writeFileSync(
        join(overlay.cacheDir, `${NATIVE_THREAD_ID}.json`),
        JSON.stringify({
          scopeRef: CANONICAL_SCOPE,
          agentId: 'stella',
          projectId: 'hrc-ios',
          slotToken: 'primary-nova',
          laneRef: 'main',
        })
      )
      const established = runHook(overlay, overlay.preToolUse, toolCall('wrkc inbox --json'))
      expect(injectedCommand(established.stdout)).toContain(`ASP_SCOPE_REF='${CANONICAL_SCOPE}'`)
      expect(injectedCommand(established.stdout)).not.toContain(`codex-${NATIVE_THREAD_ID}`)
      expect(hookContext(established.stdout)).toContain('HRC registration: established')
    } finally {
      await rm(overlay.root, { recursive: true, force: true })
    }
  })
})

describe('managed hook installation preserves what it does not own', () => {
  test('installs both discovery events, keeps foreign hooks, and is idempotent', async () => {
    const overlay = await buildOverlay()
    try {
      const hooksPath = join(overlay.codexHome, 'hooks.json')
      const withForeign = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
        hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>>
      }
      withForeign.hooks['SessionStart'].push({
        matcher: '',
        hooks: [{ command: 'echo lance-owned' }],
      })
      withForeign.hooks['Stop'] = [{ matcher: '', hooks: [{ command: 'echo lance-stop' }] }]
      writeFileSync(hooksPath, JSON.stringify(withForeign, null, 2))

      await syncAgentToCodexDefault({
        agentId: 'stella',
        codexHome: overlay.codexHome,
        aspHome: join(overlay.root, 'asp-home'),
        agentsRoot: join(overlay.root, 'agents'),
        projectRoot: join(overlay.root, 'project'),
        apply: true,
        fetchRegistry: false,
        installHooks: true,
      })

      const after = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
      }
      const commandsFor = (event: string): string[] =>
        (after.hooks[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

      expect(commandsFor('SessionStart').filter((c) => c.includes('discovery'))).toHaveLength(1)
      expect(commandsFor('UserPromptSubmit').filter((c) => c.includes('discovery'))).toHaveLength(1)
      expect(commandsFor('PreToolUse').filter((c) => c.includes('pre-tool-use'))).toHaveLength(1)
      // Unmanaged handlers survive a re-sync, on a shared event and on its own.
      expect(commandsFor('SessionStart')).toContain('echo lance-owned')
      expect(commandsFor('Stop')).toContain('echo lance-stop')
    } finally {
      await rm(overlay.root, { recursive: true, force: true })
    }
  })
})
