#!/usr/bin/env bun
/**
 * Real launch runner for tmux broker routes. Invoked by absolute path
 * (`exec bun <this-file> --launch-file <json>`) inside the tmux pane: it reads
 * the launch artifact written by writeTmuxLaunchExecFiles, frame-prints the
 * launch header (system prompt + priming + key env) so the operator sees the
 * same context the legacy hrc launch printed, then spawns the harness with
 * stdio inherited.
 *
 * This is a normal module (not generated code): the launch wrapper used to be a
 * hard-coded JS string, which was untestable and unlintable. The generated
 * artifact is now pure JSON data; all behavior lives here.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { addClaudeSetupToken } from '../drivers/claude-setup-token'

import type { TmuxLaunchExecArtifact, TmuxLaunchExecPrompts } from './tmux-launch-exec'

const FRAME_WIDTH = 72
/** Key env vars surfaced in the launch header, mirroring the legacy hrc display. */
const HEADER_ENV_KEYS = ['AGENTCHAT_ID', 'ASP_PROJECT', 'AGENTCHAT_TRANSPORT']

const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`

/** Render one framed prompt section (mirrors execution/prompt-display.ts renderSection). */
function renderSection(title: string, content: string, colorCode: string): string[] {
  const color = (s: string): string => `\x1b[${colorCode}m${s}\x1b[0m`
  const lines: string[] = []
  const titleSegment = `─ ${title} `
  const topRule = '─'.repeat(Math.max(0, FRAME_WIDTH - titleSegment.length - 1))
  lines.push(color(`┌${titleSegment}`) + dim(topRule))
  lines.push(dim('│'))
  for (const line of content.split('\n')) {
    lines.push(dim('│  ') + line)
  }
  lines.push(dim('│'))
  const meta = ` ${content.length.toLocaleString()} chars`
  const bottomRule = '─'.repeat(Math.max(0, FRAME_WIDTH - meta.length - 1))
  lines.push(dim(`└${bottomRule}`) + dim(meta))
  return lines
}

/**
 * Frame-print the launch header to stdout. Best-effort: a missing or unreadable
 * system-prompt file must never block the launch. No-op when there is nothing
 * to frame (e.g. routes that carry no prompt material).
 */
export async function printLaunchHeader(
  prompts: TmuxLaunchExecPrompts | undefined,
  env: Record<string, string>
): Promise<void> {
  if (prompts === undefined) {
    return
  }
  const out: string[] = []

  let systemPrompt: string | undefined
  if (typeof prompts.systemPromptFile === 'string') {
    try {
      systemPrompt = await readFile(prompts.systemPromptFile, 'utf8')
    } catch {
      systemPrompt = undefined
    }
  }
  if (systemPrompt !== undefined && systemPrompt.length > 0) {
    const mode = prompts.systemPromptMode === 'append' ? 'append' : 'replace'
    out.push('')
    out.push(...renderSection(`System Prompt (${mode})`, systemPrompt, '36'))
  }

  if (typeof prompts.initialPrompt === 'string' && prompts.initialPrompt.length > 0) {
    out.push('')
    out.push(...renderSection('Priming Prompt', prompts.initialPrompt, '35'))
  }

  const envEntries = HEADER_ENV_KEYS.filter((key) => env[key]).map((key) => `  ${key}=${env[key]}`)
  if (envEntries.length > 0) {
    out.push('')
    out.push(dim('─ env ─'))
    out.push(...envEntries.map((entry) => dim(entry)))
  }

  if (out.length > 0) {
    process.stdout.write(`${out.join('\n')}\n\n`)
  }
}

/**
 * Treat the broker-composed launch artifact as the complete harness environment.
 *
 * The broker already reduced ambient state to its explicit allowlist before it
 * wrote this artifact. Merging the runner's own process.env here would bypass
 * that fence and could reintroduce credentials the broker deliberately omitted.
 *
 * The one exception is the pane identity tmux sets on this runner: TMUX and
 * TMUX_PANE name the pane the harness is about to run in, and Claude Code needs
 * them to ask tmux whether it passes Kitty graphics through.
 *
 * In a pane, images are also forced on. Claude Code reads the outer terminal
 * from tmux's #{client_termtype} once at startup, and an HRC seat starts in a
 * detached session before any client attaches, so that read is empty and it
 * draws no pictures for the life of the process. Forced, it redraws them on the
 * focus-in an attach brings (T-12030).
 */
const PANE_ENV_KEYS = ['TMUX', 'TMUX_PANE']

export function buildTmuxHarnessSpawnEnv(
  artifact: TmuxLaunchExecArtifact,
  paneEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(artifact.env ?? {})) {
    if (typeof value === 'string') {
      env[key] = value
    }
  }
  for (const key of PANE_ENV_KEYS) {
    const value = paneEnv[key]
    if (value) env[key] = value
  }
  if (env['TMUX']) env['CLAUDE_CODE_FORCE_TERMINAL_IMAGES'] = '1'
  return env
}

/**
 * Best-effort: post one synthetic `SessionEnd` envelope to the broker's hook
 * callback socket when the harness process exits.
 *
 * Codex CLI emits NO upstream signal on `/quit` — no SessionEnd hook, no
 * session-end OTEL event; `/quit` is a shutdown-first clean process exit. The
 * Claude tmux driver gets its teardown from Claude's own SessionEnd hook
 * (→ continuation.cleared → HRC reaps the broker-tmux lease → operator detaches).
 * To give codex the same teardown without a pane-death watcher, we stand on the
 * one signal codex DOES give — its process exiting — which the launch runner
 * already holds via `child.on('exit')`. We synthesize the SessionEnd here and
 * post it on the SAME per-invocation callback socket the codex hook bridge uses,
 * carrying the identity fields (invocation/runtime/generation/socket) so the
 * driver's durable-identity fence accepts it. Reason mirrors Claude's semantics:
 * a clean exit (`/quit`) is `prompt_input_exit` (drop continuation, reap); a
 * crash/signal is `other` (keep the continuation so resume durability survives —
 * T-01761). Gated by HARNESS_BROKER_SYNTH_SESSION_END so only the codex driver
 * opts in; the claude driver, which fires a real SessionEnd, is untouched.
 */
export async function postSyntheticSessionEnd(
  env: Record<string, string>,
  code: number | null,
  signal: NodeJS.Signals | null
): Promise<void> {
  const socketPath = env['HARNESS_BROKER_CALLBACK_SOCKET']
  const invocationId = env['HARNESS_BROKER_INVOCATION_ID']
  if (!socketPath || !invocationId) {
    return
  }
  const reason = signal === null && code === 0 ? 'prompt_input_exit' : 'other'
  const generationRaw = env['HARNESS_BROKER_HOOK_GENERATION']
  const generation =
    generationRaw !== undefined && generationRaw !== '' && Number.isFinite(Number(generationRaw))
      ? Number(generationRaw)
      : undefined
  const runtimeId = env['HARNESS_BROKER_RUNTIME_ID']
  const envelope = {
    invocationId,
    ...(runtimeId ? { runtimeId } : {}),
    ...(generation !== undefined ? { generation } : {}),
    callbackSocket: socketPath,
    hookData: { hook_event_name: 'SessionEnd', reason },
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (!settled) {
        settled = true
        resolve()
      }
    }
    const timer = setTimeout(done, 1000)
    timer.unref?.()
    try {
      const conn = connect(socketPath, () => {
        conn.end(JSON.stringify(envelope))
      })
      // Drain the listener's reply (see postEnvelope): under Bun >= 1.4 a
      // paused half-closed socket never closes and this waits out the timer.
      conn.resume()
      conn.on('error', () => {
        clearTimeout(timer)
        done()
      })
      conn.on('close', () => {
        clearTimeout(timer)
        done()
      })
    } catch {
      clearTimeout(timer)
      done()
    }
  })
}

/** Read the launch artifact, print the header, spawn the harness, and mirror its exit. */
export async function runTmuxLaunch(launchFilePath: string): Promise<never> {
  const artifact = JSON.parse(await readFile(launchFilePath, 'utf8')) as TmuxLaunchExecArtifact
  const argv = Array.isArray(artifact.argv) ? artifact.argv : []
  const command = argv[0]
  if (typeof command !== 'string' || command.length === 0) {
    process.stderr.write('harness-broker tmux launch: empty argv in launch artifact\n')
    process.exit(1)
  }
  const env = buildTmuxHarnessSpawnEnv(artifact)

  await printLaunchHeader(artifact.prompts, env)

  const childEnv = { ...env }
  if (artifact.claudeSetupToken === true) {
    try {
      await addClaudeSetupToken(childEnv)
    } catch (error) {
      process.stderr.write(`harness-broker tmux launch failed: ${String(error)}\n`)
      process.exit(1)
    }
  }
  const child: ChildProcess = spawn(command, argv.slice(1), {
    cwd: typeof artifact.cwd === 'string' ? artifact.cwd : process.cwd(),
    env: childEnv,
    stdio: 'inherit',
  })

  return await new Promise<never>(() => {
    child.on('error', (error) => {
      process.stderr.write(
        `harness-broker tmux launch failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
      process.exit(1)
    })
    child.on('exit', (code, signal) => {
      void (async () => {
        // Synthesize the harness-exit teardown signal for drivers that opt in
        // (codex, which emits no SessionEnd hook of its own). Awaited so the
        // envelope flushes to the broker socket before we mirror the exit.
        if (env['HARNESS_BROKER_SYNTH_SESSION_END']) {
          await postSyntheticSessionEnd(env, code, signal)
        }
        if (signal) {
          process.kill(process.pid, signal)
        } else {
          process.exit(code ?? 0)
        }
      })()
    })
  })
}

/** Run the launch runner with its flags (`harness-broker tmux-launch …` or the module file). */
export async function runTmuxLaunchCli(argv: readonly string[]): Promise<void> {
  const flagIndex = argv.indexOf('--launch-file')
  const launchFilePath = flagIndex === -1 ? undefined : argv[flagIndex + 1]
  if (!launchFilePath) {
    process.stderr.write('harness-broker tmux launch: missing --launch-file\n')
    process.exit(1)
  }
  await runTmuxLaunch(launchFilePath)
}

if (import.meta.main) {
  await runTmuxLaunchCli(process.argv.slice(2))
}
