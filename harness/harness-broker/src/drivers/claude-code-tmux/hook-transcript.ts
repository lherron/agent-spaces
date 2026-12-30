import { existsSync } from 'node:fs'
import type {
  EventProvenance,
  InvocationEventPayloadMap,
  InvocationEventType,
  TurnId,
} from 'spaces-harness-broker-protocol'
import type { NormalizeOutcome } from '../../capture/capture-gate'
import type { CaptureGate } from '../../capture/capture-gate'
import { asRecord, getString, unwrapHookPayload } from '../hook-json'
import { createJsonlByteOffsetTailer } from '../jsonl-byte-tailer'
import { CLAUDE_CODE_TMUX_DRIVER_KIND } from './hook-events'
import {
  CLAUDE_IGNORED_ATTACHMENT_TYPES,
  CLAUDE_IGNORED_ROW_TYPES,
  CLAUDE_KNOWN_QUEUE_OPERATIONS,
  CLAUDE_KNOWN_SYSTEM_SUBTYPES,
  CLAUDE_UNKNOWN_ATTACHMENT_FAMILY,
  CLAUDE_UNKNOWN_ROW_FAMILY,
} from './native-types'
import { createTranscriptMessages } from './transcript-messages'

/**
 * Claude Code session-transcript reader (T-02027, T-07849 rev 12).
 *
 * The reader forwards queue operations, queued-command attachments, and plain
 * user rows to the driver's disposition mirror in strict transcript order. It
 * deliberately mints no prompt event by itself: enqueue is only harness-local
 * limbo, while remove+queued_command and a plain user row are context-entry
 * evidence and therefore the only points where attribution may be announced.
 *
 * Hook reads and native file notifications share a serialized byte cursor.
 * Message assembly and API failure evidence live in transcript-messages.
 */
export type ClaudeHookTranscriptReader = {
  /**
   * Process a single raw hook in hook order. Transcript rows are committed to
   * the raw journal and normalized in strict file order; events reach the
   * broker through the injected `emit`, stamped with the provenance of the row
   * that produced them.
   */
  handleHook: (hook: Record<string, unknown>, turnId?: string | undefined) => void
  /**
   * Read any transcript bytes appended since the last read WITHOUT a triggering
   * hook, emitting the same events `handleHook` would. The driver calls this on
   * native file-change notifications and in `stop()` (before `reset()`). The
   * byte-offset tailer is the dedupe mechanism: rows already consumed by a
   * prior read are not replayed.
   */
  drain: () => void
  /**
   * Flush the held assistant message as this turn's TERMINAL prose, stamped
   * with the provenance of the transcript row that carried it.
   *
   * The Claude `Stop` hook is the synchronous CONTROL that says "the turn is
   * over"; the assistant ROW is the evidence of what was said. Claude writes
   * the turn's closing `system` rows only AFTER the Stop hooks return, so
   * without this seam a transcript-primary `conversation` would have no
   * successor row to flush against at the moment HRC needs the final message.
   * Returns TRUE when the turn's terminal message is on the ledger from the
   * transcript: flushed now, or already flushed as `end_turn` prose by a row
   * Claude wrote before this `Stop` was read (T-11837).
   */
  flushTerminalAssistantMessage: () => boolean
  /**
   * TRUE when {@link flushTerminalAssistantMessage} would return TRUE. The
   * record handler waits on this before a `Stop` may take the
   * `last_assistant_message` fallback (T-11837).
   */
  hasTerminalProse: () => boolean
  /** TRUE once SessionStart named a transcript file that exists on disk. */
  hasTranscript: () => boolean
  /**
   * The `Stop` fallback minted `text` because the turn's `assistant` row was
   * not on disk yet. If that row lands before the next `user` row, it is the
   * same fact and is not emitted again (T-11837).
   */
  coverTerminalMessage: (text: string) => void
  reset: () => void
}

export type ClaudeHookTranscriptReaderOptions = {
  now: () => Date
  invocationId: string
  getCurrentTurnId: () => string | undefined
  /**
   * Emits a normalized event. The driver wires this to its provenance-stamping
   * emit wrapper, so an event minted while a raw row is being normalized
   * carries that row's provenance.
   */
  emit: <K extends InvocationEventType>(
    type: K,
    payload: InvocationEventPayloadMap[K],
    extra?:
      | { turnId?: TurnId | undefined; driver?: { kind: string; rawType?: string | undefined } }
      | undefined
  ) => void
  onApiError?: ((turnId: string) => void) | undefined
  /**
   * A non-error `assistant` row or a `tool_result` block was normalized for
   * this turn: an earlier API error is no longer its latest evidence.
   */
  onTurnEvidence?: ((turnId: string) => void) | undefined
  /**
   * Observes one queue-operation / attachment / user row. Returns TRUE when the
   * row produced a broker fact (an attribution action), FALSE when it only
   * updated mirror state, or a narrow explicit disposition for a transcript
   * signature whose meaning depends on the mirror's current turn state.
   */
  onTranscriptEntry?:
    | ((
        entry: Record<string, unknown>,
        context: { precededByStopHookCancelled: boolean }
      ) => boolean | NormalizeOutcome | undefined)
    | undefined
  onAssistantMessageStarted?:
    | ((messageId: string, entry: Record<string, unknown>) => void)
    | undefined
  /** This invocation's normalization cursor. Absent in the isolated unit harness. */
  capture?: CaptureGate | undefined
  /**
   * Run `body` with `provenance` active on the driver's emit seam, restoring
   * whatever was active before. Transcript rows are normalized INSIDE a hook
   * record's normalization, so without this the events a transcript row mints
   * would inherit the HOOK record's provenance and report native evidence as
   * hook-observed — the exact falsehood §7.2 exists to prevent.
   */
  withProvenance?: (<T>(provenance: EventProvenance, body: () => T) => T) | undefined
  /**
   * Announces the transcript file selected by SessionStart. The driver uses
   * this to arm native append notifications; reads themselves still flow
   * through {@link ClaudeHookTranscriptReader.drain}, so the byte-offset
   * tailer remains the single source of ordering and deduplication.
   */
  onTranscriptPath?: ((path: string) => void) | undefined
  /**
   * Announces that a hook-driven tail read found the selected transcript file.
   * This is the lazy watcher-arm seam: it adds no wakeup of its own.
   */
  onTranscriptAvailable?: ((path: string) => void) | undefined
  /**
   * A continuation points SessionStart at a transcript that already contains
   * prior turns. Snapshot its EOF when SessionStart arrives so only rows from
   * this resumed launch enter the new invocation's canonical ledger.
   */
  resumeFromTranscriptEnd?: boolean | undefined
}

export function createClaudeHookTranscriptReader(
  options: ClaudeHookTranscriptReaderOptions
): ClaudeHookTranscriptReader {
  const sourceKey = `provider-jsonl:${options.invocationId}`
  const tailer = createJsonlByteOffsetTailer({
    // A replaced or truncated transcript is a new source epoch: byte offsets
    // recorded before it address a different file (§7.1).
    onEpochChange: () => options.capture?.rotateEpoch(sourceKey),
  })
  const messages = createTranscriptMessages(options)
  let previousWasStopHookCancelled = false
  let transcriptPath: string | undefined
  /** Session-cumulative cost/usage roll-up (`type:'cost-state'`). */
  const processCostStateRow = (
    entry: Record<string, unknown>,
    turnIdText?: string | undefined
  ): NormalizeOutcome => {
    // The row TYPE is carried by the raw record's provenance, so it is stripped
    // from the body rather than smuggled into the usage shape.
    const { type: _rowType, ...usage } = entry
    // T-08430 — a cost-state snapshot is already broken out per model under
    // `modelUsage`. It names ONE model only when that map has a single key; a
    // session that spanned two models has no single identity and the field is
    // omitted rather than picking a winner (the per-model detail survives in
    // the usage body either way).
    const model = soleModelUsageKey(usage['modelUsage'])
    options.emit(
      'usage.updated',
      {
        usage,
        ...(model !== undefined
          ? { model: { id: model, source: 'provider-response' as const } }
          : {}),
      },
      {
        ...(turnIdText !== undefined ? { turnId: turnIdText as TurnId } : {}),
        driver: { kind: CLAUDE_CODE_TMUX_DRIVER_KIND, rawType: 'transcript.cost-state' },
      }
    )
    return { disposition: 'normalized', detail: 'cost-state' }
  }

  /** `type:'system'` rows, dispositioned per pinned subtype (T-07873 §B). */
  const classifySystemRow = (
    entry: Record<string, unknown>,
    turnIdText?: string | undefined
  ): NormalizeOutcome => {
    const subtype = getString(entry, 'subtype')
    if (subtype === undefined || !CLAUDE_KNOWN_SYSTEM_SUBTYPES.has(subtype)) {
      return {
        disposition: 'blocked-unknown',
        family: CLAUDE_UNKNOWN_ROW_FAMILY,
        message: `Unknown Claude system row subtype: ${subtype ?? '(none)'}`,
      }
    }
    if (subtype === 'turn_duration' || subtype === 'stop_hook_summary') {
      // The transcript's turn terminal. READ and pinned, but NOT the primary:
      // `turn-bracket` stays `hook` because this row does not exist for an
      // interrupted turn and is written only after the Stop hooks return.
      // The measurement is on CLAUDE_CODE_TMUX_AUTHORITY.
      return { disposition: 'duplicate', detail: describeTurnTerminalRow(entry, subtype) }
    }
    if (subtype === 'compact_boundary') {
      // Same kind as the Codex driver's, so HRC records both as one fact.
      const { trigger, preTokens, postTokens } = asRecord(entry['compactMetadata'])
      options.emit(
        'diagnostic',
        {
          level: 'info',
          source: 'harness',
          kind: 'compaction',
          message: 'Claude compacted the conversation',
          data: { trigger, preTokens, postTokens },
        },
        {
          ...(turnIdText !== undefined ? { turnId: turnIdText as TurnId } : {}),
          driver: { kind: CLAUDE_CODE_TMUX_DRIVER_KIND, rawType: 'transcript.system' },
        }
      )
      return { disposition: 'normalized', detail: 'compact_boundary' }
    }
    return { disposition: 'ignored-known', detail: `system:${subtype}` }
  }

  /** `type:'attachment'` rows the disposition mirror did not claim. */
  const classifyAttachmentRow = (entry: Record<string, unknown>): NormalizeOutcome => {
    const attachmentRecord = asRecord(entry['attachment'])
    const attachmentType = getString(attachmentRecord, 'type')
    if (attachmentType === 'hook_blocking_error') {
      // The other side of the Stop DECISION bridge: when the broker BLOCKS a
      // Stop (the structured-output retry), Claude records the block as this
      // attachment and feeds the reason back into the conversation. Found by
      // the T-07873 structured-output live leg — the only path that exercises a
      // blocking hook decision, which is why no archived session contains one.
      // Ignored-known with the reason kept and the `command` (which carries
      // socket paths) deliberately dropped, exactly as `hook_cancelled` does.
      const blocking = asRecord(attachmentRecord['blockingError'])
      return {
        disposition: 'ignored-known',
        detail: JSON.stringify({
          hookName: getString(attachmentRecord, 'hookName') ?? null,
          hookEvent: getString(attachmentRecord, 'hookEvent') ?? null,
          blockingError: getString(blocking, 'blockingError') ?? null,
        }),
      }
    }
    if (attachmentType === 'hook_cancelled') {
      const hookName = getString(attachmentRecord, 'hookName')
      previousWasStopHookCancelled = hookName === 'Stop'
      return {
        disposition: 'ignored-known',
        detail: JSON.stringify({
          hookName: hookName ?? null,
          hookEvent: getString(attachmentRecord, 'hookEvent') ?? null,
          durationMs:
            typeof attachmentRecord['durationMs'] === 'number'
              ? attachmentRecord['durationMs']
              : null,
          timedOut:
            typeof attachmentRecord['timedOut'] === 'boolean' ? attachmentRecord['timedOut'] : null,
        }),
      }
    }
    if (attachmentType !== undefined && CLAUDE_IGNORED_ATTACHMENT_TYPES.has(attachmentType)) {
      return { disposition: 'ignored-known', detail: `attachment:${attachmentType}` }
    }
    if (attachmentType === 'queued_command') {
      // Seen by the mirror but not (yet) matched to a pending submission —
      // mirror state changed, no fact minted.
      return { disposition: 'state-only', detail: 'attachment:queued_command' }
    }
    return {
      disposition: 'blocked-unknown',
      family: CLAUDE_UNKNOWN_ATTACHMENT_FAMILY,
      message: `Unknown Claude attachment type: ${attachmentType ?? '(none)'}`,
    }
  }

  /**
   * Normalize ONE committed transcript row and report its disposition (§6.1).
   * Nothing here decides what a row MEANS beyond routing it: the disposition
   * mirror owns queue semantics, and this function only says whether the row
   * produced a fact, only moved state, was already owned by the hook path, is
   * known-and-ignorable, or is a vocabulary drift that must be surfaced.
   */
  const processLine = (
    row: TranscriptRow,
    turnIdText?: string,
    provenance?: EventProvenance
  ): NormalizeOutcome => {
    const precededByStopHookCancelled = previousWasStopHookCancelled
    // Adjacency is literal transcript adjacency. Every row consumes the
    // signature; only a named Stop hook_cancelled row below arms it again.
    previousWasStopHookCancelled = false
    if ('outcome' in row) return row.outcome
    const { entry } = row
    const entryType = getString(entry, 'type')
    if (entryType === undefined) {
      return {
        disposition: 'blocked-unknown',
        family: CLAUDE_UNKNOWN_ROW_FAMILY,
        message: 'Claude transcript row has no type',
      }
    }

    if (entryType === 'queue-operation') {
      // Check the operation NAME here, before the mirror sees it. The mirror
      // reports what it cannot match against its buffer; only this table knows
      // what Claude has ever emitted, and turn attribution is load-bearing, so
      // an operation outside the pinned vocabulary is reported as drift rather
      // than routed onward as a state change (T-07849 item 11 → law 6d04d5de,
      // as amended by T-07883: it warns loudly and the cursor advances).
      const operation = getString(entry, 'operation')
      if (operation === undefined || !CLAUDE_KNOWN_QUEUE_OPERATIONS.has(operation)) {
        return {
          disposition: 'blocked-unknown',
          family: 'submission-disposition',
          message: `Unknown Claude queue operation: ${operation ?? '(none)'}`,
        }
      }
    }

    // A message ends when a row belonging to something else arrives. Only
    // `user` and `system` rows do that: the TUI interleaves `attachment`,
    // `last-prompt` and friends between the block rows of ONE message, so
    // flushing on those would split a message in two.
    if (entryType === 'user' || entryType === 'system') {
      messages.boundary(entryType)
    }

    if (entryType === 'assistant') {
      return messages.assistant(entry, turnIdText, provenance)
    }

    if (entryType === 'cost-state') return processCostStateRow(entry, turnIdText)
    if (entryType === 'system') return classifySystemRow(entry, turnIdText)

    if (entryType === 'queue-operation' || entryType === 'attachment' || entryType === 'user') {
      // `tool_result` blocks are the primary evidence for `tool.call.completed`
      // (T-07873 scope A); the `PostToolUse` hook keeps firing as the
      // synchronous control and its fact is a duplicate.
      const mintedToolResults =
        entryType === 'user' ? messages.toolResults(entry, turnIdText) : false
      const observation = options.onTranscriptEntry?.(entry, {
        precededByStopHookCancelled,
      })
      if (typeof observation === 'object') return observation
      if (observation === true || mintedToolResults) {
        const interruptedMessageId = getString(entry, 'interruptedMessageId')
        // The interrupt terminal's evidence IS this row; carrying the id of the
        // message it cut off makes the ledger record say which one.
        return interruptedMessageId !== undefined
          ? { disposition: 'normalized', detail: JSON.stringify({ interruptedMessageId }) }
          : { disposition: 'normalized' }
      }
      if (entryType === 'attachment') return classifyAttachmentRow(entry)
      // A queue op or user row the mirror consumed without minting: it advanced
      // the deterministic mirror state (enqueue, dequeue, an echoed prompt).
      return { disposition: 'state-only', detail: entryType }
    }

    if (CLAUDE_IGNORED_ROW_TYPES.has(entryType)) {
      return { disposition: 'ignored-known', detail: entryType }
    }

    return {
      disposition: 'blocked-unknown',
      family: CLAUDE_UNKNOWN_ROW_FAMILY,
      message: `Unknown Claude transcript row type: ${entryType}`,
    }
  }

  /**
   * Commit every newly appended row verbatim and normalize it in file order.
   * When no capture gate is wired (the isolated driver unit harness) the row is
   * normalized directly — the classification is identical, only the durable
   * journal and disposition are absent.
   */
  const readRows = (explicitTurnId?: string | undefined): void => {
    tailer.readNewLines((line, cursor) => {
      const turnIdText = explicitTurnId ?? options.getCurrentTurnId()
      const row = decodeRow(line)
      const capture = options.capture
      if (capture === undefined) {
        // No capture gate (isolated driver unit harness): the classification is
        // identical, but nothing else will report a blocked-unknown row, so the
        // warning is emitted here rather than silently dropped.
        const outcome = processLine(row, turnIdText)
        if (outcome.disposition === 'blocked-unknown') {
          options.emit(
            'capture.warning',
            { message: outcome.message, raw: line },
            { driver: { kind: CLAUDE_CODE_TMUX_DRIVER_KIND, rawType: 'transcript' } }
          )
        }
        return
      }
      capture.ingest(
        {
          provider: 'anthropic',
          driverKind: CLAUDE_CODE_TMUX_DRIVER_KIND,
          sourceKind: 'provider-jsonl',
          sourceKey,
          sourceCursor: cursor,
          nativeType: row.nativeType,
          rawBytes: Buffer.from(line, 'utf8'),
        },
        (captured) => {
          const provenance = captured.provenance()
          const run = () => processLine(row, turnIdText, provenance)
          return options.withProvenance === undefined
            ? run()
            : options.withProvenance(provenance, run)
        }
      )
    })
    if (transcriptPath !== undefined && existsSync(transcriptPath)) {
      options.onTranscriptAvailable?.(transcriptPath)
    }
  }

  return {
    handleHook(hook: Record<string, unknown>, explicitTurnId?: string | undefined): void {
      const unwrapped = unwrapHookPayload(hook)
      const rawType = getString(unwrapped, 'hook_event_name')

      if (rawType === 'SessionStart') {
        const selectedPath = getString(unwrapped, 'transcript_path')
        if (selectedPath !== undefined && selectedPath.length > 0) {
          if (
            tailer.retarget(selectedPath, {
              startAtEnd: options.resumeFromTranscriptEnd === true,
            })
          ) {
            transcriptPath = selectedPath
            options.onTranscriptPath?.(selectedPath)
          }
        }
        return
      }

      readRows(explicitTurnId)
    },

    drain(): void {
      readRows()
    },

    flushTerminalAssistantMessage: messages.flushTerminalAssistantMessage,
    hasTerminalProse: messages.hasTerminalProse,
    coverTerminalMessage: messages.coverTerminalMessage,

    hasTranscript(): boolean {
      return transcriptPath !== undefined && existsSync(transcriptPath)
    },

    reset(): void {
      tailer.clear()
      transcriptPath = undefined
      previousWasStopHookCancelled = false
      messages.reset()
    },
  }
}

/**
 * Native type recorded on the raw record: the row's `type`, refined with the
 * discriminator that actually distinguishes its behaviour (queue operation,
 * attachment subtype). Parsing failures still get a type so the record is
 * addressable when an operator releases it.
 */
type TranscriptRow =
  | { nativeType: string; entry: Record<string, unknown> }
  | { nativeType: string; outcome: NormalizeOutcome }

function decodeRow(line: string): TranscriptRow {
  if (!line.trim()) {
    return {
      nativeType: 'unparsable',
      outcome: { disposition: 'ignored-known', detail: 'blank line' },
    }
  }
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return invalidRow('unparsable', 'Claude transcript row is not valid JSON')
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return invalidRow('non-object', 'Claude transcript row is not a JSON object')
  }
  const record = entry as Record<string, unknown>
  return { nativeType: nativeTypeOf(record), entry: record }
}

function invalidRow(nativeType: string, message: string): TranscriptRow {
  return {
    nativeType,
    outcome: { disposition: 'blocked-unknown', family: CLAUDE_UNKNOWN_ROW_FAMILY, message },
  }
}

function nativeTypeOf(entry: Record<string, unknown>): string {
  const entryType = getString(entry, 'type') ?? 'untyped'
  if (entryType === 'queue-operation') {
    return `queue-operation:${getString(entry, 'operation') ?? '(none)'}`
  }
  if (entryType === 'attachment') {
    const attachmentRecord = asRecord(entry['attachment'])
    const attachmentType = getString(attachmentRecord, 'type')
    return `attachment:${attachmentType ?? '(none)'}`
  }
  if (entryType === 'system') {
    // The subtype is what distinguishes the turn terminal from a cosmetic
    // notice, so it belongs on the ledger's native type (T-07873).
    return `system:${getString(entry, 'subtype') ?? '(none)'}`
  }
  return entryType
}

/**
 * Detail recorded on a turn-terminal `system` row's disposition. The row is a
 * `duplicate` — the `Stop` hook owns `turn-bracket` — but the numbers it
 * carries are why that decision was made, so they stay visible in the ledger
 * instead of being reduced to the row's name.
 */
function describeTurnTerminalRow(entry: Record<string, unknown>, subtype: string): string {
  const detail: Record<string, unknown> = { subtype }
  if (typeof entry['durationMs'] === 'number') detail['durationMs'] = entry['durationMs']
  if (typeof entry['messageCount'] === 'number') detail['messageCount'] = entry['messageCount']
  if (typeof entry['stopReason'] === 'string') detail['stopReason'] = entry['stopReason']
  if (typeof entry['preventedContinuation'] === 'boolean') {
    detail['preventedContinuation'] = entry['preventedContinuation']
  }
  return JSON.stringify(detail)
}

/**
 * The single model named by a `cost-state` row's `modelUsage` map, or
 * `undefined` when the map is absent, empty, or spans more than one model
 * (T-08430).
 */
function soleModelUsageKey(value: unknown): string | undefined {
  const keys = Object.keys(asRecord(value))
  return keys.length === 1 && keys[0] !== undefined && keys[0].length > 0 ? keys[0] : undefined
}
