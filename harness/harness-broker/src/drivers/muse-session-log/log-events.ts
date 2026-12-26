import type {
  InvocationEventEnvelope,
  InvocationEventFor,
  InvocationEventType,
  InvocationId,
  MessageId,
  ToolCallId,
  TurnId,
} from 'spaces-harness-broker-protocol'
import { createInvocationEventSequencer } from '../../events'
import { asRecord, getNumber, getString } from '../hook-json'
import { usageContext } from '../usage-context'
import {
  MUSE_IGNORED_SESSION_KINDS,
  MUSE_KNOWN_PAYLOAD_TYPES,
  MUSE_KNOWN_RUN_EVENT_KINDS,
  type MuseSessionRecord,
  type MuseToolCallEntry,
  type MuseToolResultEntry,
} from './native-types'

export type MuseSessionLogNormalizer = {
  normalizeRecord: (record: MuseSessionRecord) => InvocationEventEnvelope[]
  /**
   * Session teardown the log never records: the TUI exits without a quit
   * marker, so a driver can synthesize continuation.cleared off harness exit
   * through the SAME sequencer (ordering with polled turn events preserved).
   */
  sessionEnded: (reason: string) => InvocationEventEnvelope[]
}

export type MuseSessionLogNormalizerOptions = {
  invocationId: string
  now: () => Date
  driverKind: string
  /** Continuation provider stamped on `continuation.updated` (`'meta'` for hrcpty, `'muse'` for tmux). */
  continuationProvider?: string | undefined
}

type MappedLogEvent = {
  [K in InvocationEventType]: InvocationEventFor<K> & {
    turnId?: TurnId | undefined
    itemId?: string | undefined
  }
}[InvocationEventType]

type ActiveTool = {
  toolCallId: string
  name: string
}

type TurnState = {
  opened: boolean
  closed: boolean
  prompt?: string | undefined
  pendingDrainedPrompts: string[]
  assistantTexts: string[]
  toolsByCallId: Map<string, ActiveTool>
  completedCallIds: Set<string>
  toolActivity: boolean
  usageTexts: string[]
}

/**
 * Unwrap one `session.jsonl` line into session records. Most lines are flat
 * event envelopes; the leading permission frame wraps children whose
 * `record_json` carries the envelope. Unparseable lines (and omitted-live-only
 * markers lacking `payload_type`) yield [] — the tail advances past them.
 */
export function parseMuseSessionLine(line: string): MuseSessionRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return []
  }
  const root = asRecord(parsed)
  if (root['retained_frame'] !== undefined) {
    const out: MuseSessionRecord[] = []
    const children = root['children']
    if (Array.isArray(children)) {
      for (const child of children) {
        const recordJson = getString(asRecord(child), 'record_json')
        if (recordJson === undefined) continue
        try {
          const rec = asRecord(JSON.parse(recordJson))
          const record = toSessionRecord(rec)
          if (record !== undefined) out.push(record)
        } catch {
          // Skip the unreadable child; the tail advances past it.
        }
      }
    }
    return out
  }
  const record = toSessionRecord(root)
  return record === undefined ? [] : [record]
}

function toSessionRecord(envelope: Record<string, unknown>): MuseSessionRecord | undefined {
  const payloadType = getString(envelope, 'payload_type')
  if (payloadType === undefined) return undefined
  const sequence = envelope['sequence']
  const recordedAt = envelope['recorded_at']
  const stream = asRecord(envelope['stream'])
  const sessionId = getString(stream, 'id')
  return {
    sequence: typeof sequence === 'number' ? sequence : -1,
    ...(typeof recordedAt === 'number' ? { recordedAt } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    payloadType,
    payload: envelope['payload'],
  }
}

function toolCallEntries(event: Record<string, unknown>): MuseToolCallEntry[] {
  const calls = event['tool_calls']
  if (!Array.isArray(calls)) return []
  const out: MuseToolCallEntry[] = []
  for (const call of calls) {
    const rec = asRecord(call)
    const id = getString(rec, 'id')
    const callId = getString(rec, 'call_id')
    const name = getString(rec, 'name')
    const args = getString(rec, 'args')
    if (id === undefined || callId === undefined || name === undefined || args === undefined) {
      continue
    }
    out.push({ id, callId, name, args })
  }
  return out
}

function toolResultEntries(event: Record<string, unknown>): MuseToolResultEntry[] {
  const results = event['results']
  if (!Array.isArray(results)) return []
  const out: MuseToolResultEntry[] = []
  for (const result of results) {
    const rec = asRecord(result)
    const toolCallId = getString(rec, 'tool_call_id')
    const index = rec['tool_call_index']
    const text = getString(rec, 'text')
    if (toolCallId === undefined || typeof index !== 'number' || text === undefined) continue
    out.push({ toolCallIndex: index, toolCallId, text })
  }
  return out
}

/**
 * Extract the user prompt from a `user_steer` inbox delivery snapshot.
 * Non-user inbox sources (such as `background_task_terminal`) return undefined.
 */
function drainedUserPrompt(event: Record<string, unknown>): string | undefined {
  const snapshot = asRecord(event['delivery_snapshot'])
  const source = asRecord(snapshot['source'])
  if (source['source'] !== 'user_steer') return undefined
  const body =
    getString(asRecord(snapshot['payload']), 'prompt') ?? getString(snapshot, 'body') ?? ''
  return body.length > 0 ? body : undefined
}

export function createMuseSessionLogNormalizer(
  options: MuseSessionLogNormalizerOptions
): MuseSessionLogNormalizer {
  const invocationId = options.invocationId as InvocationId
  const driverKind = options.driverKind
  const continuationProvider = options.continuationProvider ?? 'muse'
  const sequencer = createInvocationEventSequencer({ now: options.now })
  const turns = new Map<string, TurnState>()
  const warnedKinds = new Set<string>()

  const emit = (rawType: string, event: MappedLogEvent): InvocationEventEnvelope => {
    return sequencer.nextEvent(invocationId, event, {
      ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
      ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
      driver: { kind: driverKind, rawType },
    })
  }

  const warnOnce = (rawType: string, message: string, raw: unknown): InvocationEventEnvelope[] => {
    if (warnedKinds.has(rawType)) return []
    warnedKinds.add(rawType)
    return [
      emit(rawType, {
        type: 'diagnostic',
        payload: { level: 'warn', source: 'driver', message, data: { raw } },
      }),
    ]
  }

  function turnState(runId: string): TurnState {
    let state = turns.get(runId)
    if (state === undefined) {
      state = {
        opened: false,
        closed: false,
        pendingDrainedPrompts: [],
        assistantTexts: [],
        toolsByCallId: new Map(),
        completedCallIds: new Set(),
        toolActivity: false,
        usageTexts: [],
      }
      turns.set(runId, state)
    }
    return state
  }

  function openTurn(
    runId: string,
    sessionId: string | undefined,
    rawPrompt: string | undefined
  ): InvocationEventEnvelope[] {
    const state = turnState(runId)
    if (state.opened) return []
    state.opened = true
    // A turn opened by a drained message has an empty `prompt` in `started`;
    // fill it from the drained user prompt buffered on this run so the
    // delivery is matched to its submission (spec §6.1 correction 3).
    const prompt =
      rawPrompt !== undefined && rawPrompt.length > 0
        ? rawPrompt
        : state.pendingDrainedPrompts.shift()
    const extraDrained = state.pendingDrainedPrompts.splice(0)
    if (prompt !== undefined && prompt.length > 0) state.prompt = prompt
    const turnId = runId as TurnId
    const events: InvocationEventEnvelope[] = [
      emit('turn.open', {
        type: 'turn.started',
        payload: {
          turnId,
          source: 'observed',
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(prompt !== undefined && prompt.length > 0 ? { prompt } : {}),
        },
        turnId,
      }),
    ]
    if (prompt !== undefined && prompt.length > 0) {
      events.push(
        emit('turn.open', {
          type: 'user.message',
          payload: { content: prompt, turnId },
          turnId,
        })
      )
    }
    for (const drained of extraDrained) {
      events.push(
        emit('run:inbox_item_drained', {
          type: 'user.message',
          payload: { content: drained, turnId },
          turnId,
        })
      )
    }
    return events
  }

  // Turn-submit intake: the authoritative user-message boundary. The
  // command_id IS the run_id the following run events carry.
  function normalizeIntake(record: MuseSessionRecord): InvocationEventEnvelope[] {
    const payload = asRecord(record.payload)
    const entry = asRecord(payload['record'])
    const command = asRecord(entry['command'])
    if (command['kind'] !== 'turn_submit') return []
    const commandId = getString(entry, 'command_id')
    const prompt = getString(command, 'prompt')
    if (commandId === undefined) return []
    return openTurn(commandId, record.sessionId, prompt)
  }

  // Tool execution spans. `assistant_tool_calls_committed` owns tool start and
  // `tool_result_batch_committed` owns tool completion (one completion per
  // call, from the result row — spec §6.1 correction 1). `effect.started` only
  // seeds tool names if the commit row was not seen first; `effect.terminal`
  // never mints a duplicate empty completion.
  function normalizeEffect(record: MuseSessionRecord): InvocationEventEnvelope[] {
    if (record.payloadType !== 'tool_batch.effect.started') return []
    const payload = asRecord(record.payload)
    const entry = asRecord(payload['record'])
    const runId = getString(payload, 'run_id')
    const callId = getString(entry, 'call_id')
    const toolName = getString(entry, 'tool_name')
    if (runId === undefined || callId === undefined || toolName === undefined) return []
    const state = turnState(runId)
    if (!state.toolsByCallId.has(callId)) {
      state.toolsByCallId.set(callId, { toolCallId: callId, name: toolName })
    }
    return []
  }

  function normalizeTerminal(
    runId: string,
    turnId: TurnId,
    rawType: string,
    event: Record<string, unknown>,
    sessionId: string | undefined
  ): InvocationEventEnvelope[] {
    const state = turnState(runId)
    if (state.closed) return []
    state.closed = true
    const finalOutput = state.assistantTexts.at(-1) ?? ''
    const outcome = getString(event, 'terminal') ?? 'completed'
    const reason = getString(event, 'reason')
    const events: InvocationEventEnvelope[] =
      outcome === 'completed'
        ? [
            emit(rawType, {
              type: 'turn.completed',
              payload: {
                turnId,
                status: 'completed',
                finalOutput,
                producedContent: finalOutput.length > 0 || state.toolActivity,
              },
              turnId,
            }),
          ]
        : [
            emit(rawType, {
              type: 'turn.interrupted',
              payload: {
                turnId,
                status: 'interrupted',
                ...(finalOutput.length > 0 ? { finalOutput } : {}),
                ...(reason !== undefined ? { reason } : {}),
              },
              turnId,
            }),
          ]
    if (sessionId !== undefined) {
      events.push(
        emit(rawType, {
          type: 'continuation.updated',
          payload: {
            provider: continuationProvider,
            kind: 'session',
            key: sessionId,
          },
        })
      )
    }
    return events
  }

  function normalizeModelCompleted(
    runId: string,
    turnId: TurnId,
    rawType: string,
    event: Record<string, unknown>
  ): InvocationEventEnvelope[] {
    const usage = asRecord(event['usage'])
    turnState(runId).usageTexts.push('model_completed')
    const modelId = getString(event, 'reported_model') ?? getString(event, 'model')
    const inputTokens = getNumber(usage, 'input_tokens')
    const outputTokens = getNumber(usage, 'output_tokens')
    const context =
      inputTokens !== undefined && outputTokens !== undefined
        ? usageContext(inputTokens + outputTokens)
        : undefined
    return [
      emit(rawType, {
        type: 'usage.updated',
        payload: {
          usage: event['usage'] ?? {},
          ...(modelId !== undefined && modelId.length > 0
            ? { model: { id: modelId, source: 'provider-response' as const } }
            : {}),
          ...(context !== undefined ? { context } : {}),
        },
        turnId,
      }),
    ]
  }

  function normalizeRunEvent(
    record: MuseSessionRecord,
    runId: string,
    eventKind: string,
    event: Record<string, unknown>
  ): InvocationEventEnvelope[] {
    const turnId = runId as TurnId
    const rawType = `run:${eventKind}`

    switch (eventKind) {
      case 'started': {
        return openTurn(runId, record.sessionId, getString(event, 'prompt'))
      }
      case 'assistant_message_committed': {
        const text = getString(event, 'text') ?? ''
        const messageId = getString(event, 'message_id')
        if (text.length === 0 || messageId === undefined) return []
        turnState(runId).assistantTexts.push(text)
        return [
          emit(rawType, {
            type: 'assistant.message.completed',
            payload: {
              messageId: messageId as MessageId,
              content: [{ type: 'text', text }],
              final: true,
            },
            turnId,
            itemId: messageId,
          }),
        ]
      }
      case 'assistant_tool_calls_committed': {
        const entries = toolCallEntries(event)
        if (entries.length === 0) return []
        const state = turnState(runId)
        state.toolActivity = true
        return entries.map((entry) => {
          state.toolsByCallId.set(entry.callId, {
            toolCallId: entry.callId,
            name: entry.name,
          })
          let input: unknown = entry.args
          try {
            input = JSON.parse(entry.args)
          } catch {
            // Keep the raw args string when it is not JSON.
          }
          return emit(rawType, {
            type: 'tool.call.started',
            payload: {
              toolCallId: entry.callId as ToolCallId,
              name: entry.name,
              input,
            },
            turnId,
            itemId: entry.callId,
          })
        })
      }
      case 'tool_result_batch_committed': {
        const entries = toolResultEntries(event)
        if (entries.length === 0) return []
        const state = turnState(runId)
        state.toolActivity = true
        const out: InvocationEventEnvelope[] = []
        for (const entry of entries) {
          if (state.completedCallIds.has(entry.toolCallId)) continue
          const tool = state.toolsByCallId.get(entry.toolCallId)
          state.completedCallIds.add(entry.toolCallId)
          out.push(
            emit(rawType, {
              type: 'tool.call.completed',
              payload: {
                toolCallId: entry.toolCallId as ToolCallId,
                name: tool?.name ?? 'tool',
                isError: false,
                result: {
                  output: entry.text,
                  content: [{ type: 'text', text: entry.text }],
                },
              },
              turnId,
              itemId: entry.toolCallId,
            })
          )
        }
        return out
      }
      case 'model_completed': {
        return normalizeModelCompleted(runId, turnId, rawType, event)
      }
      case 'goal_usage_attribution': {
        const usage = asRecord(event['record'])['quantity'] ?? event
        turnState(runId).usageTexts.push(eventKind)
        return [
          emit(rawType, {
            type: 'usage.updated',
            payload: { usage: usage ?? {} },
            turnId,
          }),
        ]
      }
      case 'inbox_item_queued': {
        // Do not report queued messages until they are drained into a run:
        // an interrupt can move a queued message to the next turn (spec §6.1
        // correction 2).
        return []
      }
      case 'inbox_item_drained': {
        const body = drainedUserPrompt(event)
        if (body === undefined) return []
        const targetRunId = getString(asRecord(event['drain_target_run_stream']), 'id') ?? runId
        const targetState = turnState(targetRunId)
        if (!targetState.opened) {
          // Drain preceded `started` on the target run (e.g. a queued message
          // promoted to its own turn after an interrupt). Hold the prompt so
          // `started` emits `turn.started` with it and `user.message` after.
          targetState.pendingDrainedPrompts.push(body)
          return []
        }
        const targetTurnId = targetRunId as TurnId
        return [
          emit(rawType, {
            type: 'user.message',
            payload: { content: body, turnId: targetTurnId },
            turnId: targetTurnId,
          }),
        ]
      }
      case 'terminal': {
        return normalizeTerminal(runId, turnId, rawType, event, record.sessionId)
      }
      case 'run_retracted': {
        const state = turnState(runId)
        if (state.closed) return []
        state.closed = true
        const finalOutput = state.assistantTexts.at(-1) ?? ''
        const reason = getString(event, 'reason')
        return [
          emit(rawType, {
            type: 'turn.interrupted',
            payload: {
              turnId,
              status: 'interrupted',
              ...(finalOutput.length > 0 ? { finalOutput } : {}),
              ...(reason !== undefined ? { reason } : {}),
            },
            turnId,
          }),
        ]
      }
      case 'user_input_prompt_requested':
      case 'user_input_prompt_settled': {
        const promptId = getString(event, 'prompt_id') ?? getString(event, 'tool_call_id')
        return [
          emit(rawType, {
            type: 'diagnostic',
            payload: {
              level: 'info',
              source: 'driver',
              message: `${driverKind}: user input ${eventKind} (approval/question flow)`,
              data: {
                ...(promptId !== undefined ? { promptId } : {}),
                toolName: getString(event, 'tool_name'),
              },
            },
            turnId,
          }),
        ]
      }
      default: {
        return []
      }
    }
  }

  return {
    sessionEnded(reason: string): InvocationEventEnvelope[] {
      return [
        emit('SessionEnd', {
          type: 'continuation.cleared',
          payload: { reason },
        }),
      ]
    },
    normalizeRecord(record: MuseSessionRecord): InvocationEventEnvelope[] {
      const payload = asRecord(record.payload)
      if (!MUSE_KNOWN_PAYLOAD_TYPES.has(record.payloadType)) {
        return warnOnce(
          record.payloadType,
          `${driverKind}: unknown session payload_type "${record.payloadType}"; tail continues`,
          { sequence: record.sequence, payloadType: record.payloadType }
        )
      }
      if (record.payloadType === 'runtime.command_intake.received') {
        return normalizeIntake(record)
      }
      if (
        record.payloadType === 'tool_batch.effect.started' ||
        record.payloadType === 'tool_batch.effect.terminal'
      ) {
        return normalizeEffect(record)
      }
      if (record.payloadType !== 'runtime.session') return []
      const kind = getString(payload, 'kind')
      if (kind !== undefined && MUSE_IGNORED_SESSION_KINDS.has(kind)) return []
      if (kind !== 'run') {
        return warnOnce(
          `runtime.session:${String(kind)}`,
          `${driverKind}: unknown runtime.session kind "${String(kind)}"; tail continues`,
          { sequence: record.sequence }
        )
      }
      const event = asRecord(payload['event'])
      const eventKind = getString(event, 'kind')
      const runId = getString(payload, 'run_id')
      if (eventKind === undefined || runId === undefined) return []
      if (!MUSE_KNOWN_RUN_EVENT_KINDS.has(eventKind)) {
        return warnOnce(
          `run:${eventKind}`,
          `${driverKind}: unknown run event kind "${eventKind}"; tail continues`,
          { sequence: record.sequence, runId }
        )
      }
      return normalizeRunEvent(record, runId, eventKind, event)
    },
  }
}
