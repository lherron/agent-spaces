import {
  parseHookJson,
  postEnvelope,
  postEnvelopeAndRead,
  readAll,
  runHookBridgeCli,
} from '../hook-bridge-transport'
import { parseHookDecision } from '../hook-callback/decision'
import { buildHookEnvelopeFromEnv } from '../hook-callback/envelope'
import { asRecord } from '../hook-json'
import { getHookEventName, queryMailHintDecision, queryMailStopDecision } from '../mail-stop-gate'

/** JSON `{sessionId, note}`: text for SessionStart to add when that conversation resumes. */
export const CLAUDE_SESSION_NOTE_ENV = 'HARNESS_BROKER_SESSION_NOTE'

/**
 * Broker-owned Claude hook bridge (H3). The `claude-code-tmux` driver installs
 * a `--settings` hook overlay whose commands invoke this bridge for each Claude
 * hook event (`UserPromptSubmit`/`MessageDisplay`/`PreToolUse`/`Stop`/…). The
 * bridge reads the raw hook JSON on stdin, wraps it in a hook ENVELOPE built
 * from the `HARNESS_BROKER_*` launch env (the real turn id lives at the env
 * level, not in the raw hook JSON — cody's Phase 3 seam), and writes the
 * envelope to the broker callback unix socket.
 *
 * This is the REAL runtime path: there is no hrc-runtime dependency and no TUI
 * stdout parsing — Claude posts hooks out-of-band to the broker socket.
 */
export interface HookBridgeOptions {
  socketPath: string
  stdin?: NodeJS.ReadableStream | undefined
  env?: Record<string, string | undefined> | undefined
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined
  /**
   * Record type for a payload that names none itself (T-10929: `StatusLine`
   * from the materialized statusline.sh). The payload is still posted verbatim.
   */
  hookEventName?: string | undefined
}

export async function runClaudeHookBridge(options: HookBridgeOptions): Promise<void> {
  const env = options.env ?? process.env
  const stdin = options.stdin ?? process.stdin
  const raw = await readAll(stdin)
  const hookData = parseHookJson(raw)
  const note = resumeNote(hookData, env)
  if (note !== undefined) {
    const stdout = options.stdout ?? process.stdout
    stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note },
      })
    )
  }
  const envelope = buildHookEnvelopeFromEnv(hookData, env)
  await postEnvelope(
    options.socketPath,
    options.hookEventName !== undefined
      ? { ...envelope, hookEventName: options.hookEventName }
      : envelope
  )
}

/** The launch's resume note, for the conversation it resumed and no other. */
function resumeNote(
  hookData: unknown,
  env: Record<string, string | undefined>
): string | undefined {
  const value = env[CLAUDE_SESSION_NOTE_ENV]
  if (value === undefined || getHookEventName(hookData) !== 'SessionStart') return undefined
  const hook = asRecord(hookData)
  const { sessionId, note } = JSON.parse(value) as { sessionId: string; note: string }
  return hook['source'] === 'resume' && hook['session_id'] === sessionId ? note : undefined
}

export async function runClaudeHookDecisionBridge(options: HookBridgeOptions): Promise<void> {
  const env = options.env ?? process.env
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const raw = await readAll(stdin)
  const hookData = parseHookJson(raw)
  const hookEventName = getHookEventName(hookData)

  if (hookEventName === 'PostToolUse') {
    const mailHint = await queryMailHintDecision(hookData, env)
    const envelope = buildHookEnvelopeFromEnv(hookData, env)
    await postEnvelope(options.socketPath, {
      ...envelope,
      ...(mailHint !== undefined ? { mailHint } : {}),
    })
    if (mailHint !== undefined) {
      stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: mailHint.hint,
          },
        })
      )
    }
    return
  }

  if (hookEventName !== 'Stop') {
    const envelope = buildHookEnvelopeFromEnv(hookData, env)
    await postEnvelope(options.socketPath, envelope)
    return
  }

  const mailStopDecision = await queryMailStopDecision(hookData, env)
  const envelope = buildHookEnvelopeFromEnv(hookData, env)
  const response = await postEnvelopeAndRead(options.socketPath, {
    ...envelope,
    ...(mailStopDecision !== undefined ? { mailStopDecision } : {}),
  })
  const decision = parseHookDecision(
    response,
    (reply) =>
      typeof reply['decision'] === 'string' ||
      typeof reply['continue'] === 'boolean' ||
      typeof reply['stopReason'] === 'string' ||
      typeof reply['suppressOutput'] === 'boolean'
  )
  if (decision !== undefined) {
    stdout.write(JSON.stringify(decision))
  }
}

/** CLI entrypoint: `harness-broker claude-hook --socket <path> [--event <name>]`. */
export async function runClaudeHookBridgeCli(args: string[]): Promise<void> {
  const eventIdx = args.indexOf('--event')
  const hookEventName = eventIdx !== -1 ? args[eventIdx + 1] : undefined
  await runHookBridgeCli({
    commandName: 'claude-hook',
    args,
    run: ({ socketPath }) =>
      runClaudeHookBridge({
        socketPath,
        ...(hookEventName !== undefined && hookEventName.length > 0 ? { hookEventName } : {}),
      }),
  })
}

/** CLI entrypoint: `harness-broker claude-hook-decision --socket <path>`. */
export async function runClaudeHookDecisionBridgeCli(args: string[]): Promise<void> {
  await runHookBridgeCli({
    commandName: 'claude-hook-decision',
    args,
    run: ({ socketPath }) => runClaudeHookDecisionBridge({ socketPath }),
  })
}
