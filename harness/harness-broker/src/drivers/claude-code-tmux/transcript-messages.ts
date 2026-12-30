import type { EventProvenance, MessageId, ToolCallId, TurnId } from 'spaces-harness-broker-protocol'
import type { NormalizeOutcome } from '../../capture/capture-gate'
import { asRecord, getString } from '../hook-json'
import { CLAUDE_CODE_TMUX_DRIVER_KIND, formatToolOutput } from './hook-events'
import type { ClaudeHookTranscriptReaderOptions } from './hook-transcript'

type MessageSink = Pick<
  ClaudeHookTranscriptReaderOptions,
  'emit' | 'withProvenance' | 'onApiError' | 'onTurnEvidence' | 'onAssistantMessageStarted'
>

type ApiErrorClass = 'rate_limit' | 'overloaded' | 'server_error' | 'auth' | 'quota'

function eventSource(rawType: string, turnId?: string) {
  return {
    ...(turnId !== undefined ? { turnId: turnId as TurnId } : {}),
    driver: { kind: CLAUDE_CODE_TMUX_DRIVER_KIND, rawType },
  }
}

export function createTranscriptMessages(options: MessageSink) {
  /** Prose the `Stop` fallback already minted; see `coverTerminalMessage`. */
  let coveredTerminalText: string | undefined
  /** An `end_turn` message was emitted since the last `user` row. */
  let finalMessageEmitted = false
  /**
   * The assistant message being assembled. Claude writes ONE ROW PER CONTENT
   * BLOCK, all rows of a message sharing one `message.id` and running along an
   * `apiBlockIndex` sequence — 155 rows carry 117 messages across the archived
   * corpus (38 of them multi-row), and a live seat under this task reached 246
   * rows for 137 messages, up to 3 rows each. A row is NOT a message. Rows of
   * one message are contiguous, so the message is flushed when a row belonging
   * to anything else arrives.
   */
  let heldAssistantMessage:
    | {
        messageId: string
        turnId?: string | undefined
        text: string
        stopReason?: string | undefined
        provenance?: EventProvenance | undefined
      }
    | undefined
  /**
   * Message ids whose usage has been reported. Every row of one message repeats
   * the SAME `message.usage` object (155/155 rows, 0 differing, measured over
   * the three archived sessions and one live one), so reporting per ROW would
   * multiply a turn's token counts by its block count.
   */
  const usageReportedMessageIds = new Set<string>()
  /**
   * `tool_use_id` -> tool name. `tool.call.completed` REQUIRES a name and the
   * `tool_result` block carries none, so the name is remembered from the
   * `tool_use` block that opened the call. Same id space as the hooks
   * (`PreToolUse.tool_use_id` == the `tool_use` block id, 16/16 on the first
   * real session), which is what lets `permission` stay hook and still
   * correlate onto a transcript-minted tool call.
   */
  const toolNamesById = new Map<string, string>()

  /**
   * Extract the human-readable API-error text from an assistant row. CC nests it
   * under `message.content[]` (array of `{type:'text', text}`), but tolerate a
   * plain-string `content` and a top-level `text` as fallbacks so the diagnostic
   * message is never `[object Object]` or empty.
   */
  const extractAssistantText = (entry: Record<string, unknown>): string => {
    const content = asRecord(entry['message'])['content']
    if (typeof content === 'string') return content.trim()
    const text = contentBlocks(entry)
      .map((part) => getString(part, 'text'))
      .join('')
    if (text.length > 0) return text.trim()
    return getString(entry, 'text')?.trim() ?? ''
  }

  const emitApiErrorDiagnostic = (
    entry: Record<string, unknown>,
    turnIdText?: string | undefined
  ): void => {
    const message = extractAssistantText(entry)
    const requestId = getString(entry, 'requestId')
    const error = getString(entry, 'error')
    const status = entry['status']
    const errorClass = classifyApiError({
      message,
      error,
      status: typeof status === 'number' ? status : undefined,
    })
    if (turnIdText !== undefined) {
      options.onApiError?.(turnIdText)
    }
    options.emit(
      'diagnostic',
      {
        level: 'error',
        source: 'harness',
        message: message.length > 0 ? message : 'Claude Code API error',
        data: {
          code: 'api_error',
          rawType: 'assistant',
          isApiErrorMessage: true,
          ...(typeof status === 'number' ? { apiErrorStatus: status } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(errorClass !== undefined ? { errorClass } : {}),
        },
      },
      eventSource('assistant', turnIdText)
    )
  }

  const contentBlocks = (entry: Record<string, unknown>): Record<string, unknown>[] => {
    const content = asRecord(entry['message'])['content']
    return Array.isArray(content)
      ? content.filter(
          (block) => block !== null && typeof block === 'object' && !Array.isArray(block)
        )
      : []
  }

  const emitWithProvenance = (provenance: EventProvenance | undefined, body: () => void): void => {
    if (provenance === undefined || options.withProvenance === undefined) {
      body()
      return
    }
    options.withProvenance(provenance, body)
  }

  const emitAssistantMessage = (
    messageId: string,
    text: string,
    final: boolean,
    turnId?: string
  ): void => {
    options.emit(
      'assistant.message.completed',
      { messageId: messageId as MessageId, content: [{ type: 'text', text }], final },
      eventSource('transcript.assistant', turnId)
    )
  }

  /**
   * Emit the held assistant message. `final` says whether this is the turn's
   * terminal answer; when it is not supplied the row's own `stop_reason`
   * decides (`end_turn` is the model saying it is done).
   */
  const flushHeldAssistantMessage = (final?: boolean): boolean => {
    const message = heldAssistantMessage
    heldAssistantMessage = undefined
    if (message === undefined || message.text.length === 0) return false
    const covered = coveredTerminalText
    coveredTerminalText = undefined
    if (covered !== undefined && message.text.trim() === covered) return false
    const isFinal = final ?? message.stopReason === 'end_turn'
    if (isFinal) finalMessageEmitted = true
    emitWithProvenance(message.provenance, () =>
      emitAssistantMessage(message.messageId, message.text, isFinal, message.turnId)
    )
    return true
  }

  /**
   * Normalize one `type:'assistant'` row: usage, tool starts, and the prose
   * that accumulates into the held message. Returns TRUE when the ROW ITSELF
   * minted (a flush of the PREVIOUS message is attributed to that message's
   * own row, not to this one).
   */
  const processAssistantRow = (
    currentRowProvenance: EventProvenance | undefined,
    entry: Record<string, unknown>,
    turnIdText?: string | undefined
  ): boolean => {
    const message = asRecord(entry['message'])
    const messageId = getString(message, 'id') ?? getString(entry, 'uuid')
    // A message STARTS on the first row that carries its id, not on every row
    // of it — Claude writes one row per content block.
    const startsNewMessage =
      messageId !== undefined && heldAssistantMessage?.messageId !== messageId
    if (startsNewMessage) {
      flushHeldAssistantMessage()
      options.onAssistantMessageStarted?.(messageId, entry)
    }

    let minted = false

    const usage = message['usage']
    if (usage !== undefined && messageId !== undefined && !usageReportedMessageIds.has(messageId)) {
      usageReportedMessageIds.add(messageId)
      // T-08430 — the assistant row names the model that served this request;
      // Claude Code resolves the model inside the CLI, so this row is the ONLY
      // truthful source and there is no harness-config fallback to fall back to.
      const model = getString(message, 'model')
      // T-10929: the row no longer carries `context`. Claude Code's own
      // statusline input is the ONE source of the context reading (fill AND
      // window); see status-line.ts. The row keeps its raw usage and model.
      options.emit(
        'usage.updated',
        {
          usage,
          ...(model !== undefined && model.length > 0
            ? { model: { id: model, source: 'provider-response' as const } }
            : {}),
        },
        eventSource('transcript.assistant', turnIdText)
      )
      minted = true
    }

    const stopReason = getString(message, 'stop_reason')
    const blocks = contentBlocks(entry)
    // Claude writes this retention marker only for provider-classified narration.
    // The display setting alone is also present on ordinary thinking rows.
    const progressId =
      blocks.length === 1 &&
      entry['thinkingDisplay'] === 'updates' &&
      entry['staysIfReplyIsCut'] === true &&
      entry['isSidechain'] !== true &&
      entry['isVirtual'] !== true
        ? getString(entry, 'uuid')
        : undefined
    let text = ''
    for (const block of blocks) {
      const blockType = getString(block, 'type')
      if (blockType === 'text') {
        text += getString(block, 'text') ?? ''
        continue
      }
      if (blockType === 'thinking' && progressId && getString(block, 'signature')) {
        const update = getString(block, 'thinking')
        if (update?.trim()) {
          // A following tool block can share the provider message id. Emit now
          // with the row's id and provenance, separately from the held final prose.
          emitAssistantMessage(progressId, update, false, turnIdText)
          minted = true
        }
      }
      if (blockType !== 'tool_use') continue
      const toolCallId = getString(block, 'id')
      if (toolCallId === undefined) continue
      const name = getString(block, 'name') ?? 'tool'
      toolNamesById.set(toolCallId, name)
      options.emit(
        'tool.call.started',
        {
          toolCallId: toolCallId as ToolCallId,
          name,
          ...(block['input'] !== undefined ? { input: block['input'] } : {}),
        },
        eventSource('transcript.assistant', turnIdText)
      )
      minted = true
    }

    if (messageId !== undefined) {
      const held = heldAssistantMessage ?? {
        messageId,
        ...(turnIdText !== undefined ? { turnId: turnIdText } : {}),
        text: '',
      }
      held.text += text
      if (stopReason !== undefined) held.stopReason = stopReason
      if (text.length > 0) held.provenance = currentRowProvenance
      else held.provenance ??= currentRowProvenance
      heldAssistantMessage = held
    }
    return minted
  }

  /** Emit `tool.call.completed` for every `tool_result` block on a user row. */
  const processToolResults = (
    entry: Record<string, unknown>,
    turnIdText?: string | undefined
  ): boolean => {
    let minted = false
    for (const block of contentBlocks(entry)) {
      if (getString(block, 'type') !== 'tool_result') continue
      const toolCallId = getString(block, 'tool_use_id')
      if (toolCallId === undefined) continue
      const name = toolNamesById.get(toolCallId) ?? 'tool'
      toolNamesById.delete(toolCallId)
      const isError = block['is_error'] === true
      const { output, responseObject } = formatToolOutput({
        toolName: name,
        toolInput: undefined,
        // `toolUseResult` is the structured result Claude records alongside the
        // block (stdout/stderr/interrupted/…); the block's own `content` is the
        // text the model saw. Prefer the structured record, fall back to it.
        toolResponse: entry['toolUseResult'] ?? block['content'],
        isError,
      })
      options.emit(
        'tool.call.completed',
        {
          toolCallId: toolCallId as ToolCallId,
          name,
          isError,
          result: {
            content: [{ type: 'text', text: output ?? '' }],
            ...(responseObject !== undefined ? { details: responseObject } : {}),
          },
        },
        eventSource('transcript.user', turnIdText)
      )
      minted = true
    }
    if (minted && turnIdText !== undefined) options.onTurnEvidence?.(turnIdText)
    return minted
  }

  return {
    assistant(
      entry: Record<string, unknown>,
      turnIdText?: string,
      provenance?: EventProvenance
    ): NormalizeOutcome {
      // API failure: CC records an assistant row flagged isApiErrorMessage with no
      // hook. Emit a non-terminal diagnostic; never a terminal/lifecycle event.
      if (entry['isApiErrorMessage'] === true) {
        emitApiErrorDiagnostic(entry, turnIdText)
        return { disposition: 'normalized' }
      }

      // Assistant rows are the PRIMARY evidence for `conversation`, `tool`
      // starts and `usage` (T-07873 scope A). One row is one CONTENT BLOCK, so
      // the prose is held and flushed when the message ends.
      const abortedMidStream = entry['isAbortedMidStream'] === true
      const minted = processAssistantRow(provenance, entry, turnIdText)
      if (turnIdText !== undefined) options.onTurnEvidence?.(turnIdText)
      if (abortedMidStream) {
        // The model was cut off. No `Stop` fires, so the closing `system` rows
        // that would flush this message are never written (0 of 2 interrupted
        // turns in the archived corpus have them). Flush what was said as a
        // NON-final message rather than losing it, and name the record on the
        // disposition so the interrupt terminal points at its evidence.
        const flushed = flushHeldAssistantMessage(false)
        return {
          disposition: minted || flushed ? 'normalized' : 'state-only',
          detail: 'isAbortedMidStream',
        }
      }
      return minted
        ? { disposition: 'normalized' }
        : { disposition: 'state-only', detail: 'assistant prose held' }
    },

    toolResults: processToolResults,

    boundary(type: 'user' | 'system'): void {
      flushHeldAssistantMessage()
      // Once the next prompt arrives, no late row can match the previous Stop.
      if (type === 'user') {
        coveredTerminalText = undefined
        finalMessageEmitted = false
      }
    },

    flushTerminalAssistantMessage(): boolean {
      return flushHeldAssistantMessage(true) || finalMessageEmitted
    },

    hasTerminalProse(): boolean {
      return (
        finalMessageEmitted ||
        (heldAssistantMessage !== undefined && heldAssistantMessage.text.length > 0)
      )
    },

    coverTerminalMessage(text: string): void {
      coveredTerminalText = text
    },

    reset(): void {
      coveredTerminalText = undefined
      finalMessageEmitted = false
      heldAssistantMessage = undefined
      usageReportedMessageIds.clear()
      toolNamesById.clear()
    },
  }
}

function classifyApiError(options: {
  message: string
  error?: string | undefined
  status?: number | undefined
}): ApiErrorClass | undefined {
  const text = `${options.error ?? ''} ${options.message}`.toLowerCase()

  // Text wins over status because providers sometimes reuse 429 for both
  // rate-limiting and exhausted quota/billing states.
  if (/\bquota\b|billing|credit|balance|payment required|insufficient funds/.test(text)) {
    return 'quota'
  }
  if (
    /invalid[_ -]?api[_ -]?key|authentication|unauthorized|forbidden|auth[_ -]?error/.test(text)
  ) {
    return 'auth'
  }
  if (/rate[_ -]?limit|too many requests/.test(text)) {
    return 'rate_limit'
  }
  if (/overload|capacity/.test(text)) {
    return 'overloaded'
  }
  if (
    /server[_ -]?error|internal server|service unavailable|bad gateway|gateway timeout/.test(text)
  ) {
    return 'server_error'
  }

  switch (options.status) {
    case 401:
    case 403:
      return 'auth'
    case 402:
      return 'quota'
    case 429:
      return 'rate_limit'
    case 529:
      return 'overloaded'
    default:
      return options.status !== undefined && options.status >= 500 && options.status <= 599
        ? 'server_error'
        : undefined
  }
}
