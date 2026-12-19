import type {
  InvocationEventEnvelope,
  InvocationEventPayloadMap,
  InvocationEventType,
  TurnId,
} from 'spaces-harness-broker-protocol'
import type { NormalizeOutcome } from '../../capture/capture-gate'
import type { DriverContext } from '../driver'
import { asRecord as asHookRecord, getString } from '../hook-json'
import { CLAUDE_CODE_TMUX_DRIVER_KIND, type ClaudeCodeHookEventNormalizer } from './hook-events'
import { CLAUDE_STOP_HOOK_FEEDBACK_PREFIX } from './native-types'
import {
  type ClaudeAttributionAction,
  type ClaudeTranscriptQueueOperation,
  type ClaudeTurnAttribution,
  claudeMessageText,
} from './turn-attribution'

/** The driver's provenance-stamping emit seam. */
export type CapturedEmit = <K extends InvocationEventType>(
  type: K,
  payload: InvocationEventPayloadMap[K],
  extra?: Parameters<DriverContext['emit']>[2]
) => void

/** Re-emit one event the hook normalizer produced, keeping its correlation. */
export function forwardNormalizedEvent(emit: CapturedEmit, event: InvocationEventEnvelope): void {
  emit(event.type, event.payload, {
    ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
    ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
    ...(event.driver !== undefined ? { driver: event.driver } : {}),
  })
}

export interface ClaudeAttributionEventSink {
  /**
   * Turn the disposition mirror's actions into broker events. Returns TRUE
   * when the batch produced at least one action, which is how the raw row
   * that triggered it earns `normalized` rather than `state-only`.
   */
  emitActions(actions: ClaudeAttributionAction[], rawType: string): boolean
  /** Route one queue-operation / attachment / user transcript row to the mirror. */
  observeTranscriptEntry(
    entry: Record<string, unknown>,
    context: { precededByStopHookCancelled: boolean }
  ): boolean | NormalizeOutcome
  /**
   * Take the mirror warnings raised while normalizing the CURRENT raw record.
   * The record's normalize callback turns them into exactly one blocked-unknown
   * disposition, so the durable disposition and the warning come from the
   * single place that owns both.
   */
  takeUnclassified(): Array<{ message: string; raw: unknown }>
}

export function createClaudeAttributionEventSink(options: {
  emit: CapturedEmit
  normalizer: ClaudeCodeHookEventNormalizer
  attribution: ClaudeTurnAttribution
  admissionStateChanged: () => void
}): ClaudeAttributionEventSink {
  const { emit, normalizer, attribution } = options
  let unclassified: Array<{ message: string; raw: unknown }> = []
  // Claude writes a `<local-command-caveat>` row right before the
  // `<command-name>` record of a command it ran locally (/model, /effort,
  // /login, ...). That record's `parentUuid` names the caveat; a skill or
  // prompt command (/loop) has no caveat and DOES run a model turn (T-10851).
  let lastLocalCommandCaveatUuid: string | undefined

  function emitActions(actions: ClaudeAttributionAction[], rawType: string): boolean {
    const driver = { kind: CLAUDE_CODE_TMUX_DRIVER_KIND, rawType }
    for (const action of actions) {
      const inputId = 'inputId' in action ? action.inputId : undefined
      const inputField = inputId !== undefined ? { inputId } : {}
      const extra = (turnId?: TurnId) => ({
        ...(turnId !== undefined ? { turnId } : {}),
        ...inputField,
        driver,
      })
      switch (action.kind) {
        case 'prompt-echo':
          // `conversation` is transcript-primary: the prompt text is minted
          // from the `user` row, not from the hook that disposed it.
          emit(
            'user.message',
            { content: action.content, turnId: action.turnId },
            extra(action.turnId)
          )
          break
        case 'recorded':
          emit(
            'user.message',
            {
              content: action.content,
              ...(action.turnId !== undefined ? { turnId: action.turnId } : {}),
            },
            extra(action.turnId)
          )
          break
        case 'executed':
          normalizer.activateTurn(action.turnId)
          emit(
            'turn.started',
            { turnId: action.turnId, source: 'hook-observed', ...inputField },
            extra(action.turnId)
          )
          if (action.mintsConversation) {
            emit(
              'user.message',
              { content: action.content, turnId: action.turnId, ...inputField },
              extra(action.turnId)
            )
          }
          emit(
            'submission.executed',
            { submissionId: action.submissionId, turnId: action.turnId },
            extra(action.turnId)
          )
          break
        case 'absorbed':
          if (action.mintsConversation !== false) {
            emit(
              'user.message',
              { content: action.content, turnId: action.turnId, ...inputField },
              extra(action.turnId)
            )
          }
          emit(
            'submission.absorbed',
            { submissionId: action.submissionId, turnId: action.turnId },
            extra(action.turnId)
          )
          break
        case 'cancelled':
          emit(
            'submission.cancelled',
            { submissionId: action.submissionId, reason: action.reason },
            extra()
          )
          break
        case 'started':
          normalizer.activateTurn(action.turnId)
          emit(
            'turn.started',
            { turnId: action.turnId, source: 'hook-observed' },
            extra(action.turnId)
          )
          break
        case 'interrupted':
          for (const event of normalizer.normalizeInterrupted(action.turnId)) {
            forwardNormalizedEvent(emit, event)
          }
          break
        case 'warning':
          // A mirror warning is a blocked-unknown in `submission-disposition`
          // (T-07849 item 11). Do NOT emit a bare capture.warning here — the
          // capture gate owns that event so it can ALSO record the durable
          // disposition and the broker.err line; emitting one here too would
          // put two warnings on the stream for one fact.
          unclassified.push({ message: action.message, raw: action.raw })
          break
      }
    }
    return actions.length > 0
  }

  function observeTranscriptEntry(
    entry: Record<string, unknown>,
    context: { precededByStopHookCancelled: boolean }
  ): boolean | NormalizeOutcome {
    const entryType = getString(entry, 'type')
    if (entryType === 'queue-operation') {
      const actions = attribution.observeQueueOperation(entry as ClaudeTranscriptQueueOperation)
      const minted = emitActions(actions, 'queue-operation')
      options.admissionStateChanged()
      return minted
    }
    if (entryType === 'attachment') {
      const attachment = asHookRecord(entry['attachment'])
      if (getString(attachment, 'type') !== 'queued_command') return false
      return emitActions(
        attribution.observeQueuedCommand(
          claudeMessageText(attachment['prompt']),
          entry,
          isHumanOrigin(attachment)
        ),
        'queued_command'
      )
    }
    if (entryType === 'user' && isLocalCommandRecord(entry, lastLocalCommandCaveatUuid)) {
      return { disposition: 'ignored-known', detail: 'local command record' }
    }
    if (entryType === 'user') {
      lastLocalCommandCaveatUuid = isLocalCommandCaveat(entry)
        ? getString(entry, 'uuid')
        : undefined
    }
    const userObservation = classifyTranscriptUserEntry(entry)
    if (userObservation?.kind === 'hook-feedback') {
      return { disposition: 'ignored-known', detail: 'stop hook feedback' }
    }
    if (userObservation?.kind === 'compaction') {
      return { disposition: 'ignored-known', detail: userObservation.detail }
    }
    if (userObservation?.kind === 'interrupted') {
      const hadActiveTurn = attribution.activeTurnId !== undefined
      const minted = emitActions(
        attribution.observeInterrupt(entry, context),
        'transcript.interrupt'
      )
      if (!minted && !hadActiveTurn && context.precededByStopHookCancelled) {
        return {
          disposition: 'ignored-known',
          detail: 'late interrupt marker; Stop hook cancelled after delivery',
        }
      }
      return minted
    }
    if (userObservation?.kind === 'prompt') {
      return emitActions(
        attribution.observePlainUser(userObservation.content, entry, isHumanOrigin(entry)),
        'transcript.user'
      )
    }
    return false
  }

  return {
    emitActions,
    observeTranscriptEntry,
    takeUnclassified() {
      const taken = unclassified
      unclassified = []
      return taken
    },
  }
}

function classifyTranscriptUserEntry(
  entry: Record<string, unknown>
):
  | { kind: 'prompt'; content: string }
  | { kind: 'interrupted' }
  | { kind: 'hook-feedback' }
  | { kind: 'compaction'; detail: string }
  | undefined {
  // Compaction and Claude's local commands write `user` rows that no operator
  // submitted to the model: no UserPromptSubmit precedes them and no Stop hook
  // follows, so minting a turn from one pins the seat busy forever (T-10332).
  if (entry['isCompactSummary'] === true)
    return { kind: 'compaction', detail: 'compaction summary' }
  const message = asHookRecord(entry['message'])
  const content = message['content']
  if (typeof content === 'string') {
    const localCommand = classifyLocalCommandRow(content)
    if (localCommand !== undefined) return { kind: 'compaction', detail: localCommand }
    // A hook the broker BLOCKED writes its reason back into the conversation as
    // an ordinary user row. It is harness feedback about a broker decision, not
    // an operator prompt — routing it to the disposition mirror would warn
    // "a plain user row arrived while a turn is active" on every retry.
    if (content.startsWith(CLAUDE_STOP_HOOK_FEEDBACK_PREFIX)) return { kind: 'hook-feedback' }
    // Claude marks harness-injected user rows (`isMeta: true`) that no operator
    // submitted — e.g. the `<system-reminder>` written after `/rename` or
    // image-dimension notes. Peer-injected prompts also carry `isMeta: true`
    // alongside `turnOrigin: "peer"` and DO open a turn; non-turn meta rows
    // have no `turnOrigin` and get no UserPromptSubmit or Stop, so routing one
    // to the mirror opens a phantom turn that swallows the next send (T-16966).
    if (entry['isMeta'] === true && typeof entry['turnOrigin'] !== 'string') {
      return { kind: 'compaction', detail: 'meta user row' }
    }
    return content.length > 0 ? { kind: 'prompt', content } : undefined
  }
  if (!Array.isArray(content)) return undefined
  const text = content
    .map((part) =>
      part !== null && typeof part === 'object' && !Array.isArray(part)
        ? getString(part as Record<string, unknown>, 'text')
        : undefined
    )
    .filter((part): part is string => part !== undefined)
    .join('')
    .trim()
  if (
    text === '[Request interrupted by user]' ||
    text === '[Request interrupted by user for tool use]'
  ) {
    return { kind: 'interrupted' }
  }
  // Claude also writes block rows nobody typed: skill bodies, image sources.
  if (!isHumanOrigin(entry) || entry['isMeta'] === true) return undefined
  const prompt = claudeMessageText(content)
  return prompt === undefined ? undefined : { kind: 'prompt', content: prompt }
}

/** Claude marks what a person (or the broker typing for one) submitted. */
function isHumanOrigin(record: Record<string, unknown>): boolean {
  return getString(asHookRecord(record['origin']), 'kind') === 'human'
}

function userRowText(entry: Record<string, unknown>): string | undefined {
  const content = asHookRecord(entry['message'])['content']
  return typeof content === 'string' ? content : undefined
}

function isLocalCommandCaveat(entry: Record<string, unknown>): boolean {
  return userRowText(entry)?.startsWith('<local-command-caveat>') === true
}

/** A `<command-name>` record whose parent row is the local-command caveat. */
function isLocalCommandRecord(
  entry: Record<string, unknown>,
  caveatUuid: string | undefined
): boolean {
  return (
    caveatUuid !== undefined &&
    getString(entry, 'parentUuid') === caveatUuid &&
    userRowText(entry)?.startsWith('<command-name>') === true
  )
}

/**
 * The rows a typed `/compact` writes around the summary: the bare command row,
 * then the caveat / command-name / stdout records Claude keeps for every local
 * command. Only `/compact` is matched by name — a `<command-name>` row can also
 * echo a skill or custom command that DOES run a model turn.
 */
function classifyLocalCommandRow(content: string): string | undefined {
  if (/^\/compact(?:\s|$)/.test(content)) return 'compact command'
  if (content.startsWith('<command-name>/compact</command-name>')) return 'compact command record'
  if (
    content.startsWith('<local-command-caveat>') ||
    content.startsWith('<local-command-stdout>') ||
    content.startsWith('<local-command-stderr>')
  ) {
    return 'local command output'
  }
  return undefined
}
