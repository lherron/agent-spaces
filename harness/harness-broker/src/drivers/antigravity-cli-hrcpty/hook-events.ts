import { existsSync } from 'node:fs'
import type {
  EventProvenance,
  InputId,
  MessageId,
  ToolCallId,
  TurnId,
} from 'spaces-harness-broker-protocol'
import type { CapturedRecord } from '../../capture/capture-gate'
import {
  createAntigravityInteraction,
  matchesAntigravityHook,
} from '../antigravity-shared/interaction'
import {
  type TranscriptRow,
  createAntigravityTranscript,
  framedUserRequest,
} from '../antigravity-shared/transcript'
import { createClaudeTranscriptWakeup } from '../claude-code-tmux/transcript-wakeup'
import type { DriverContext } from '../driver'
import { asRecord, getNumber, getString } from '../hook-json'
import { type AntigravityHookEnvelope, WORKSPACE_MISMATCH } from './hook-bridge'
import { ANTIGRAVITY_DRIVER_KIND } from './launch'

type EmitExtra = NonNullable<Parameters<DriverContext['emit']>[2]>
type Reply = Record<string, unknown>
type Delivery = {
  text: string
  normalized: string
  inputId: InputId | undefined
  turnId: TurnId
  pasted: boolean
  sawWorking: boolean
  settleTimer?: ReturnType<typeof setTimeout> | undefined
}
type Tool = {
  id: ToolCallId
  name: string
  row?: TranscriptRow
  post?: { error: string | undefined; extra: EmitExtra }
}
type Turn = {
  id: TurnId
  inputId: InputId | undefined
  latestHook: { event: string; startedAt: number }
  openedAt: number
  finalOutput?: string
  producedContent: boolean
  mailContinuation?: { text: string; firstStep: number } | undefined
  terminal?: 'completed' | 'interrupted'
}

// Same bound as Codex reasoning summaries: forensics evidence, not a stream.
const MAX_REASONING_SUMMARY_CHARS = 4_096
// Bounded settle window after a paste confirms empty while agy stays idle
// without opening a turn (for example, a local slash command like /usage).
const DEFAULT_NO_TURN_SETTLE_MS = 5_000

/**
 * Normalize text the same way bracketed paste and agy's input box do:
 * strip paste brackets, turn CR/CRLF into LF, expand tabs to four spaces, and
 * trim outer whitespace. Used only for delivery attribution — the observed
 * prompt text emitted in `turn.started` and `user.message` stays verbatim.
 */
export function normalizeAntigravityPrompt(text: string): string {
  return text
    .replaceAll('\x1b[200~', '')
    .replaceAll('\x1b[201~', '')
    .replace(/\r\n?/g, '\n')
    .replaceAll('\t', '    ')
    .trim()
}

const HOOKS = new Set([
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'StatusLine',
])

export function createAntigravityHookEvents(options: {
  ctx: DriverContext
  env: Record<string, string>
  callbackSocket: string
  onReady: (provenance?: EventProvenance) => void
  onWorkspaceMismatch: () => void
  onMissedMail: (text: string) => void
  noTurnSettleMs?: number | undefined
}) {
  const { ctx, env } = options
  const noTurnSettleMs = options.noTurnSettleMs ?? DEFAULT_NO_TURN_SETTLE_MS
  const transcript = createAntigravityTranscript(ctx, ANTIGRAVITY_DRIVER_KIND)
  // No hook fires between agy's final answer and its Stop hook, which can come
  // seconds later. Watching the transcript emits rows as agy writes them, so a
  // prompt queued in that gap cannot overtake the answer. Hooks still drain.
  let watchedPath: string | undefined
  const wakeup = createClaudeTranscriptWakeup({
    onChange: () => {
      if (!closed && active !== undefined) drainTranscript(active)
    },
    onLost: (path, detail) =>
      ctx.emit('diagnostic', {
        level: 'warn',
        source: 'driver',
        message: `Antigravity transcript watch lost (${path}): ${detail}; rows now arrive with hooks only`,
      }),
  })
  const tools = new Map<number, Tool>()
  let turnNumber = 0
  let humanSubmissions = 0
  let ready = false
  let closed = false
  let active: Turn | undefined
  const pendingDeliveries: Delivery[] = []
  let transcriptPath: string | undefined
  let firstStep = 0
  let conversationId: string | undefined
  let contextSize: number | undefined
  let statusTime = 0
  let idle = false
  const interaction = createAntigravityInteraction({
    ctx,
    env,
    transcript,
    isClosed: () => closed,
    active: () => active,
    isIdle: () => idle,
    onMissedMail: options.onMissedMail,
  })

  function nextTurnId(): TurnId {
    return `turn_${ctx.invocationId}_${++turnNumber}` as TurnId
  }

  function clearDeliveryTimer(delivery: Delivery): void {
    if (delivery.settleTimer !== undefined) {
      clearTimeout(delivery.settleTimer)
      delivery.settleTimer = undefined
    }
  }

  function clearAllDeliveryTimers(): void {
    for (const delivery of pendingDeliveries) clearDeliveryTimer(delivery)
  }

  function takePendingDelivery(prompt: string | undefined): Delivery | undefined {
    if (prompt === undefined) return undefined
    const normalized = normalizeAntigravityPrompt(prompt)
    if (normalized.length === 0) return undefined
    const exactIndex = pendingDeliveries.findIndex((item) => item.normalized === normalized)
    if (exactIndex >= 0) {
      const [matched] = pendingDeliveries.splice(exactIndex, 1)
      if (matched !== undefined) clearDeliveryTimer(matched)
      return matched
    }
    const embedded = pendingDeliveries.filter(
      (item) => item.normalized.length > 0 && normalized.includes(item.normalized)
    )
    if (embedded.length === 0) return undefined
    const longest = Math.max(...embedded.map((item) => item.normalized.length))
    const winner = embedded.find((item) => item.normalized.length === longest)
    if (winner === undefined) return undefined
    const index = pendingDeliveries.indexOf(winner)
    if (index >= 0) pendingDeliveries.splice(index, 1)
    clearDeliveryTimer(winner)
    return winner
  }

  function settleUnopenedDelivery(delivery: Delivery): void {
    delivery.settleTimer = undefined
    if (closed || active !== undefined || !idle || delivery.sawWorking) return
    const index = pendingDeliveries.indexOf(delivery)
    if (index < 0) return
    pendingDeliveries.splice(index, 1)
    if (delivery.inputId !== undefined) {
      ctx.emit(
        'submission.lost',
        { submissionId: delivery.inputId, reason: 'left-queue-unattributed' },
        { inputId: delivery.inputId }
      )
      ctx.admissionStateChanged?.()
    }
  }

  function extraFor(rawType: string, turn?: Turn, provenance?: EventProvenance): EmitExtra {
    return {
      driver: { kind: ANTIGRAVITY_DRIVER_KIND, rawType },
      turnId: turn?.id,
      inputId: turn?.inputId,
      provenance,
    }
  }

  function drainTranscript(turn: Turn): void {
    if (transcriptPath === undefined) return
    transcript.drain(transcriptPath, firstStep, (row, provenance) => {
      const extra = { ...extraFor(row.type, turn, provenance), sourceTime: row.time }
      const text = framedUserRequest(row.content)
      if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && text !== undefined) {
        ctx.emit('user.message', { content: text, turnId: turn.id, inputId: turn.inputId }, extra)
      }

      interaction.observeRow(turn, row, extra)

      if (row.type === 'PLANNER_RESPONSE') {
        // agy writes no prose beside tool calls; its per-step `thinking` is the
        // only mid-turn narration. Carried like Codex reasoning summaries: a
        // bounded `diagnostic` of kind `reasoning`, never assistant output.
        const thinking = row.thinking?.trim()
        if (thinking) {
          ctx.emit(
            'diagnostic',
            {
              level: 'debug',
              source: 'driver',
              kind: 'reasoning',
              message: 'Antigravity reasoning summary captured',
              data: {
                summary: thinking.slice(0, MAX_REASONING_SUMMARY_CHARS),
                truncated: thinking.length > MAX_REASONING_SUMMARY_CHARS,
              },
            },
            { ...extra, itemId: `rsn_${ctx.invocationId}_${row.step}` }
          )
        }
        if (row.content) {
          const messageId = `msg_${ctx.invocationId}_${row.step}` as MessageId
          ctx.emit(
            'assistant.message.completed',
            { messageId, content: [{ type: 'text', text: row.content }] },
            { ...extra, itemId: messageId }
          )
          turn.finalOutput = row.content
          turn.producedContent = true
        }
        if (row.inputTokens !== undefined || row.outputTokens !== undefined) {
          const inputTokens = row.inputTokens ?? 0
          const outputTokens = row.outputTokens ?? 0
          const cacheReadTokens = row.cacheReadTokens ?? 0
          ctx.emit(
            'usage.updated',
            {
              usage: { inputTokens, outputTokens, cacheReadInputTokens: cacheReadTokens },
              model:
                row.model === undefined
                  ? undefined
                  : { id: row.model, source: 'provider-response' },
              context: {
                usedTokens: inputTokens + cacheReadTokens + outputTokens,
                windowTokens: contextSize,
              },
            },
            extra
          )
        }
      }

      const tool = tools.get(row.step)
      if (tool !== undefined) tool.row = row
    })
  }

  function settleTools(turn: Turn, extra: EmitExtra, atTerminal: boolean): void {
    for (const [step, tool] of tools) {
      const { id, name, row, post } = tool
      if (row === undefined && !(post !== undefined && atTerminal)) continue
      if (post !== undefined && !post.error) {
        ctx.emit('tool.call.completed', { toolCallId: id, name, result: row?.content }, post.extra)
      } else if (post !== undefined || atTerminal || row?.status === 'ERROR') {
        ctx.emit(
          'tool.call.failed',
          {
            toolCallId: id,
            name,
            code: post === undefined ? 'antigravity_tool_no_post_hook' : 'antigravity_tool_error',
            message: row?.error || post?.error || row?.content || 'Antigravity tool failed',
          },
          post?.extra ?? { ...extra, turnId: turn.id }
        )
      } else {
        continue
      }
      tools.delete(step)
    }
  }

  function endTurn(turn: Turn, terminal: 'completed' | 'interrupted', extra: EmitExtra): void {
    if (active !== turn) return
    drainTranscript(turn)
    settleTools(turn, extra, true)
    turn.terminal = terminal
    active = undefined
    tools.clear()
    const settleSteer = interaction.takeSteer()
    if (terminal === 'completed') {
      ctx.emit(
        'turn.completed',
        {
          turnId: turn.id,
          status: terminal,
          finalOutput: turn.finalOutput,
          producedContent: turn.producedContent,
        },
        extra
      )
      interaction.terminalMail(turn)
    } else {
      ctx.emit(
        'turn.interrupted',
        { turnId: turn.id, status: terminal, finalOutput: turn.finalOutput },
        extra
      )
    }
    settleSteer()
  }

  function observeStatus(envelope: AntigravityHookEnvelope, provenance?: EventProvenance): void {
    const turn = active
    if (
      envelope.startedAt < statusTime ||
      (turn !== undefined && envelope.startedAt < turn.openedAt)
    ) {
      return
    }
    statusTime = envelope.startedAt
    const window = getNumber(asRecord(envelope.payload['context_window']), 'context_window_size')
    if (window !== undefined && window > 0) contextSize = window
    idle = envelope.payload['agent_state'] === 'idle'
    if (!idle) {
      for (const delivery of pendingDeliveries) {
        if (!delivery.pasted) continue
        delivery.sawWorking = true
        clearDeliveryTimer(delivery)
      }
    }
    if (idle && !ready) {
      ready = true
      options.onReady(provenance)
    }
    if (turn === undefined) {
      if (idle && !closed) {
        for (const delivery of pendingDeliveries) {
          if (delivery.pasted && !delivery.sawWorking && delivery.settleTimer === undefined) {
            delivery.settleTimer = setTimeout(
              () => settleUnopenedDelivery(delivery),
              noTurnSettleMs
            )
          }
        }
      }
      interaction.flushMissedMail()
      return
    }
    const extra = extraFor('StatusLine', turn, provenance)
    if (idle && envelope.startedAt >= turn.latestHook.startedAt) {
      endTurn(turn, turn.latestHook.event === 'Stop' ? 'completed' : 'interrupted', extra)
    } else if (!idle) {
      drainTranscript(turn)
    }
  }

  function observeHook(
    envelope: AntigravityHookEnvelope,
    provenance?: EventProvenance
  ): Turn | undefined {
    const { event, payload, startedAt } = envelope
    if (event === 'StatusLine') {
      observeStatus(envelope, provenance)
      return
    }
    const nextConversationId = getString(payload, 'conversationId')
    if (nextConversationId && conversationId !== nextConversationId) {
      conversationId = nextConversationId
      ctx.emit(
        'continuation.updated',
        { provider: 'google', kind: 'conversation', key: conversationId },
        extraFor(event, undefined, provenance)
      )
    }
    if (event === 'PreInvocation' && envelope.workspaceMismatch !== undefined) {
      closed = true
      ctx.emit(
        'continuation.cleared',
        { reason: WORKSPACE_MISMATCH },
        extraFor(event, active, provenance)
      )
      options.onWorkspaceMismatch()
      ctx.emit(
        'invocation.failed',
        {
          reason: WORKSPACE_MISMATCH,
          message: 'Antigravity reported a working directory different from the seat directory',
          data: envelope.workspaceMismatch,
        },
        extraFor(event, active, provenance)
      )
      return
    }

    transcriptPath = getString(payload, 'transcriptPath') ?? transcriptPath
    if (transcriptPath !== undefined && transcriptPath !== watchedPath) {
      // select tolerates a transcript agy has named but not yet created.
      watchedPath = transcriptPath
      wakeup.select(transcriptPath)
    } else if (transcriptPath !== undefined && existsSync(transcriptPath)) {
      // agy fires SessionStart and the first PreInvocation before it creates
      // the file, and available() takes a missing file as a lost watch. Arm
      // only once the file exists.
      wakeup.available(transcriptPath)
    }
    if (active === undefined && event === 'PreInvocation' && payload['invocationNum'] === 0) {
      const prompt = getString(payload, 'lastUserInput')
      const delivery = takePendingDelivery(prompt)
      clearAllDeliveryTimers()
      idle = false
      firstStep = Math.max(0, (getNumber(payload, 'initialNumSteps') ?? 1) - 1)
      active = {
        id: delivery?.turnId ?? nextTurnId(),
        inputId: delivery?.inputId,
        latestHook: { event, startedAt },
        openedAt: startedAt,
        producedContent: false,
      }
      const extra = extraFor(event, active, provenance)
      ctx.emit(
        'turn.started',
        {
          turnId: active.id,
          inputId: active.inputId,
          source: 'hook-observed',
          sessionId: conversationId,
          prompt,
        },
        extra
      )
      // Every executed prompt names its submission, as Claude's attribution
      // does. A prompt the broker did not deliver (the launch prompt carried in
      // argv, or text typed by an attached human) gets a minted id. HRC binds a
      // launch-carried run only through this event.
      ctx.emit(
        'submission.executed',
        {
          submissionId:
            delivery?.inputId ?? `human_submission_${ctx.invocationId}_${++humanSubmissions}`,
          turnId: active.id,
        },
        extra
      )
    }

    const turn = active
    if (turn === undefined || startedAt < turn.openedAt) return
    if (startedAt >= turn.latestHook.startedAt) {
      turn.latestHook = { event, startedAt }
    }
    const extra = extraFor(event, turn, provenance)
    const toolCall = asRecord(payload['toolCall'])
    const step = getNumber(payload, 'stepIdx')
    const id = getString(toolCall, 'id') as ToolCallId | undefined
    const name = getString(toolCall, 'name')
    if (
      event === 'PreToolUse' &&
      step !== undefined &&
      id !== undefined &&
      name !== undefined &&
      !tools.has(step)
    ) {
      tools.set(step, { id, name })
      turn.producedContent = true
      ctx.emit('tool.call.started', { toolCallId: id, name, input: toolCall['args'] }, extra)
    }
    const tool = step === undefined ? undefined : tools.get(step)
    if (event === 'PostToolUse' && tool !== undefined && tool.id === id) {
      tool.post = { error: getString(payload, 'error'), extra }
    }
    drainTranscript(turn)
    settleTools(turn, extra, false)
    return turn
  }

  function accept(
    envelope: AntigravityHookEnvelope
  ): Promise<Reply | undefined> | Reply | undefined {
    if (closed || !matchesAntigravityHook(envelope, ctx, env, options.callbackSocket, HOOKS)) {
      return
    }

    let turn: Turn | undefined
    let provenance: EventProvenance | undefined
    if (ctx.capture !== undefined) {
      ctx.capture.ingest(
        {
          provider: 'google',
          driverKind: ANTIGRAVITY_DRIVER_KIND,
          sourceKind: 'hook',
          sourceKey: options.callbackSocket,
          nativeType: envelope.event,
          rawBytes: Buffer.from(JSON.stringify(envelope)),
        },
        (captured: CapturedRecord) => {
          provenance = captured.provenance()
          turn = observeHook(envelope, provenance)
          return { disposition: 'normalized' }
        }
      )
    } else {
      turn = observeHook(envelope)
    }
    if (closed) return {}
    const { event, payload, startedAt } = envelope
    if (event === 'Stop') {
      return interaction.decideStop(payload, turn, startedAt, () => {
        if (turn !== undefined) endTurn(turn, 'completed', extraFor('Stop', turn, provenance))
      })
    }
    if (event === 'PreInvocation' && turn !== undefined) {
      return interaction.preInvocation(payload, turn)
    }
    return event === 'PreToolUse' ? { decision: 'allow' } : {}
  }

  return {
    accept,
    get activeTurn() {
      return active?.id
    },
    prepareDelivery(text: string, inputId: InputId | undefined): TurnId {
      const turnId = nextTurnId()
      pendingDeliveries.push({
        text,
        normalized: normalizeAntigravityPrompt(text),
        inputId,
        turnId,
        pasted: false,
        sawWorking: false,
      })
      return turnId
    },
    markPasted(turnId: TurnId): void {
      const delivery = pendingDeliveries.find((item) => item.turnId === turnId)
      if (delivery === undefined) return
      delivery.pasted = true
      if (closed || active !== undefined || !idle || delivery.sawWorking) return
      if (delivery.settleTimer !== undefined) return
      delivery.settleTimer = setTimeout(() => settleUnopenedDelivery(delivery), noTurnSettleMs)
    },
    clearDelivery(turnId: TurnId): void {
      const index = pendingDeliveries.findIndex((item) => item.turnId === turnId)
      if (index < 0) return
      const [removed] = pendingDeliveries.splice(index, 1)
      if (removed !== undefined) clearDeliveryTimer(removed)
    },
    holdSteer: interaction.holdSteer,
    close(): void {
      closed = true
      clearAllDeliveryTimers()
      pendingDeliveries.length = 0
      wakeup.close()
      interaction.close()
    },
  }
}
