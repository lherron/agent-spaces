import type {
  EventProvenance,
  InputId,
  MessageId,
  ToolCallId,
  TurnId,
} from 'spaces-harness-broker-protocol'
import type { DriverContext } from '../driver'
import { asRecord, getNumber, getString } from '../hook-json'

export const TURN_UPDATES = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'user_message_chunk',
  'plan',
])
export const SESSION_UPDATES = new Set([
  'config_option_update',
  'current_mode_update',
  'available_commands_update',
  'usage_update',
  'session_info_update',
])

type Extra = NonNullable<Parameters<DriverContext['emit']>[2]>
type Message = { id: MessageId; text: string; extra: Extra }
const REASONING_LIMIT = 4096

function contentText(content: unknown): string {
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join('\n')
  const block = asRecord(content)
  return getString(block, 'text') ?? getString(asRecord(block['content']), 'text') ?? ''
}

export function createAcpTurnEvents(
  ctx: DriverContext,
  driverKind: string,
  turnId: TurnId,
  inputId: InputId | undefined
) {
  let message: Message | undefined
  let lastMessage: Message | undefined
  let messageNumber = 0
  let thought = ''
  let thoughtExtra: Extra | undefined
  let finalOutput: string | undefined
  let producedContent = false
  const tools = new Map<ToolCallId, { name: string; text: string }>()

  function extra(rawType: string, provenance?: EventProvenance): Extra {
    return { turnId, inputId, driver: { kind: driverKind, rawType }, provenance }
  }

  function complete(message: Message, final: boolean): void {
    ctx.emit(
      'assistant.message.completed',
      {
        messageId: message.id,
        content: [{ type: 'text', text: message.text }],
        final,
      },
      { ...message.extra, itemId: message.id }
    )
    finalOutput = message.text
  }

  function sealMessage(): void {
    if (message === undefined) return
    lastMessage = message
    message = undefined
  }

  function flushThought(): void {
    const summary = thought.trim()
    if (summary)
      ctx.emit(
        'diagnostic',
        {
          level: 'debug',
          source: 'driver',
          kind: 'reasoning',
          message: 'Antigravity reasoning summary captured',
          data: {
            summary: summary.slice(0, REASONING_LIMIT),
            truncated: thought.length > REASONING_LIMIT,
          },
        },
        thoughtExtra
      )
    thought = ''
    thoughtExtra = undefined
  }

  function observeTool(kind: string, update: Record<string, unknown>, event: Extra): void {
    const toolCallId = getString(update, 'toolCallId') as ToolCallId | undefined
    if (!toolCallId) return
    const name =
      getString(update, 'name') ??
      tools.get(toolCallId)?.name ??
      getString(update, 'title') ??
      'unknown'
    if (kind === 'tool_call') {
      if (tools.has(toolCallId)) return
      tools.set(toolCallId, { name, text: '' })
      producedContent = true
      ctx.emit(
        'tool.call.started',
        {
          toolCallId,
          name,
          input: update['rawInput'],
          summary: getString(update, 'title'),
        },
        event
      )
      return
    }
    const tool = tools.get(toolCallId)
    if (tool === undefined) return
    const text = contentText(update['content'])
    switch (update['status']) {
      case 'completed': {
        const raw = update['rawOutput']
        const exitCode = getNumber(asRecord(raw), 'exit_code')
        const result = exitCode === undefined ? raw : { details: raw, exitCode }
        ctx.emit('tool.call.completed', { toolCallId, name, result }, event)
        tools.delete(toolCallId)
        break
      }
      case 'failed':
        ctx.emit(
          'tool.call.failed',
          { toolCallId, name, code: 'acp_tool_failed', message: text || 'ACP tool failed' },
          event
        )
        tools.delete(toolCallId)
        break
      default:
        if (text && text !== tool.text) {
          const delta = text.startsWith(tool.text) ? text.slice(tool.text.length) : text
          ctx.emit('tool.call.delta', { toolCallId, text: delta }, event)
          tool.text = text
        }
    }
  }

  return {
    extra,
    observe(kind: string, update: Record<string, unknown>, provenance?: EventProvenance): void {
      const event = extra(kind, provenance)
      if (kind !== 'agent_message_chunk') sealMessage()
      if (kind !== 'agent_thought_chunk') flushThought()
      switch (kind) {
        case 'agent_message_chunk': {
          const text = contentText(update['content'])
          if (!text) return
          if (message === undefined) {
            if (lastMessage !== undefined) complete(lastMessage, false)
            lastMessage = undefined
            const id = `msg_${turnId}_${++messageNumber}` as MessageId
            message = { id, text: '', extra: event }
            ctx.emit('assistant.message.started', { messageId: id }, { ...event, itemId: id })
          }
          message.text += text
          producedContent = true
          ctx.emit(
            'assistant.message.delta',
            { messageId: message.id, text },
            { ...event, itemId: message.id }
          )
          break
        }
        case 'agent_thought_chunk':
          thought = (thought + contentText(update['content'])).slice(0, REASONING_LIMIT + 1)
          thoughtExtra ??= event
          break
        case 'tool_call':
        case 'tool_call_update':
          observeTool(kind, update, event)
          break
        case 'usage_update': {
          const usedTokens = getNumber(update, 'used')
          const windowTokens = getNumber(update, 'size')
          if (usedTokens !== undefined)
            ctx.emit(
              'usage.updated',
              {
                usage: {},
                context: { usedTokens, windowTokens },
              },
              event
            )
          break
        }
      }
    },
    finish() {
      flushThought()
      sealMessage()
      if (lastMessage !== undefined) complete(lastMessage, true)
      return { finalOutput, producedContent }
    },
  }
}
