import { writeSync } from 'node:fs'
import { readFlag } from '../../cli-args'
import {
  armHookBridgeDeadline,
  parseHookJson,
  postEnvelopeAndRead,
  readAll,
} from '../hook-bridge-transport'
import { parseHookDecision } from '../hook-callback/decision'
import { asRecord, getString } from '../hook-json'

export const MUSE_HOOK_GENERATION = 1
export const MUSE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop'] as const

const CALLBACK_TIMEOUT_MS = 3_000

export type MuseHookEnvelope = {
  invocationId: string
  generation: number
  callbackSocket: string
  runtimeId?: string | undefined
  event: string
  payload: Record<string, unknown>
}

export function acceptsMuseHookReply(event: string, reply: Record<string, unknown>): boolean {
  if (Object.keys(reply).length === 0) return true
  if (event === 'Stop') {
    return (
      reply['decision'] === 'block' &&
      typeof reply['reason'] === 'string' &&
      reply['reason'].length > 0
    )
  }
  if (event === 'UserPromptSubmit') {
    const output = asRecord(reply['hookSpecificOutput'])
    return (
      output['hookEventName'] === 'UserPromptSubmit' &&
      typeof output['additionalContext'] === 'string' &&
      output['additionalContext'].length > 0
    )
  }
  return false
}

export interface MuseHookBridgeOptions {
  args: string[]
  stdin?: NodeJS.ReadableStream | undefined
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined
  timeoutMs?: number | undefined
}

/**
 * CLI entrypoint for `harness-broker muse-hook --socket <path> --invocation <id> [--runtime <id>]`.
 *
 * Muse invokes hooks with a clean login environment (none of the driver's
 * spawn variables arrive), so the binding travels as explicit CLI arguments.
 * On a missed deadline, a malformed reply, or a missing socket/invocation, the
 * bridge prints `{}` so Muse never wedges a turn.
 */
export async function runMuseHookBridge(options: MuseHookBridgeOptions): Promise<void> {
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const socketPath = readFlag(options.args, '--socket')
  const invocationId = readFlag(options.args, '--invocation')
  const runtimeId = readFlag(options.args, '--runtime')

  try {
    const payload = asRecord(parseHookJson(await readAll(stdin)))
    const event = getString(payload, 'hook_event_name') ?? ''
    if (
      socketPath !== undefined &&
      socketPath.length > 0 &&
      invocationId !== undefined &&
      invocationId.length > 0
    ) {
      const envelope: MuseHookEnvelope = {
        invocationId,
        generation: MUSE_HOOK_GENERATION,
        callbackSocket: socketPath,
        ...(runtimeId !== undefined && runtimeId.length > 0 ? { runtimeId } : {}),
        event,
        payload,
      }
      const response = await postEnvelopeAndRead(socketPath, envelope, {
        timeoutMs: options.timeoutMs ?? CALLBACK_TIMEOUT_MS,
      }).catch(() => '')
      const decision = parseHookDecision(response, (reply) => acceptsMuseHookReply(event, reply))
      stdout.write(JSON.stringify(decision ?? {}))
      return
    }
  } catch {
    // Malformed stdin or transport error falls through to `{}`.
  }
  stdout.write('{}')
}

export async function runMuseHookBridgeCli(args: string[]): Promise<void> {
  const deadline = armHookBridgeDeadline(() => {
    try {
      writeSync(1, '{}')
    } catch {
      // stdout closed; fail-open exit still proceeds
    }
  })
  try {
    await runMuseHookBridge({ args })
  } finally {
    clearTimeout(deadline)
  }
}
