import type { InputId, TurnId } from 'spaces-harness-broker-protocol'
import type { AntigravityHookEnvelope } from '../antigravity-cli-hrcpty/hook-bridge'
import type { DriverContext } from '../driver'
import { withDeliveryEvidence, withSteerRequiresOwnTurn } from '../driver'
import { getNumber, getString } from '../hook-json'
import { queryMailHintDecision, queryMailStopDecision } from '../mail-stop-gate'
import { ANTIGRAVITY_HOOK_GENERATION } from './hook-env'
import { type TranscriptRow, framedUserRequest, stopContinuationText } from './transcript'

type EmitExtra = NonNullable<Parameters<DriverContext['emit']>[2]>
type Reply = Record<string, unknown>
type Steer = {
  text: string
  inputId: InputId | undefined
  handout?: { route: 'PreInvocation' | 'Stop'; turnId: TurnId; firstStep: number }
  resolve: () => void
  reject: (error: Error) => void
}

export type AntigravityInteractionTurn = {
  id: TurnId
  latestHook: { event: string; startedAt: number }
  mailContinuation?: { text: string; firstStep: number } | undefined
  terminal?: 'completed' | 'interrupted' | 'failed'
}

// Keep the gate alive long enough to recover a reason after the CLI bridge's fallback.
const MAIL_STOP_QUERY_TIMEOUT_MS = 2_500

/**
 * agy runs its subagents in conversations of their own and fires the seat's
 * hooks for them. Their steps, transcript and conversation id are not the
 * seat's, and mail or a steer for the seat must not be handed to them.
 */
function isSubagentHook(payload: Record<string, unknown>): boolean {
  const root = getString(payload, 'rootConversationId')
  return root !== undefined && root !== '' && getString(payload, 'conversationId') !== root
}

/** A hook this returns false for gets no reply, and the bridge answers "carry on". */
export function matchesAntigravityHook(
  envelope: AntigravityHookEnvelope,
  ctx: DriverContext,
  env: Record<string, string>,
  callbackSocket: string,
  events: ReadonlySet<string>
): boolean {
  return (
    envelope.invocationId === ctx.invocationId &&
    envelope.runtimeId === env['HARNESS_BROKER_RUNTIME_ID'] &&
    envelope.generation === ANTIGRAVITY_HOOK_GENERATION &&
    envelope.callbackSocket === callbackSocket &&
    Number.isFinite(envelope.startedAt) &&
    events.has(envelope.event) &&
    (envelope.event === 'StatusLine' || !isSubagentHook(envelope.payload))
  )
}

export function createAntigravityInteraction<Turn extends AntigravityInteractionTurn>(options: {
  ctx: DriverContext
  env: Record<string, string>
  transcript: { readonly nextStep: number }
  isClosed: () => boolean
  active: () => Turn | undefined
  isIdle: () => boolean
  onMissedMail: (text: string) => void
  emitSteerMessage?: boolean
  /** Handed to agy once, with the first prompt after a resume. */
  sessionNote?: string | undefined
}) {
  const { ctx, env, transcript } = options
  let steer: Steer | undefined
  let sessionNote = options.sessionNote
  const missedMail: string[] = []

  function flushMissedMail(): void {
    if (!options.isIdle() || options.active() !== undefined) return
    for (const text of missedMail.splice(0)) options.onMissedMail(text)
  }

  function retainMissedMail(text: string): void {
    missedMail.push(text)
    flushMissedMail()
  }

  return {
    flushMissedMail,
    holdSteer(text: string, inputId: InputId | undefined): Promise<void> {
      return new Promise((resolve, reject) => {
        steer = { text, inputId, resolve, reject }
      })
    },
    observeRow(turn: Turn, row: TranscriptRow, extra: EmitExtra): void {
      const stopReason =
        row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM'
          ? stopContinuationText(row.content)
          : undefined
      const mail = turn.mailContinuation
      if (mail !== undefined && row.step >= mail.firstStep && stopReason === mail.text) {
        turn.mailContinuation = undefined
      }
      const pending = steer
      const handout = pending?.handout
      const injectedText =
        handout?.route === 'PreInvocation' &&
        row.type === 'USER_INPUT' &&
        row.source === 'SYSTEM_SDK'
          ? framedUserRequest(row.content)
          : handout?.route === 'Stop'
            ? stopReason
            : undefined
      if (
        pending === undefined ||
        handout?.turnId !== turn.id ||
        row.step < handout.firstStep ||
        injectedText !== pending.text
      )
        return
      steer = undefined
      if (options.emitSteerMessage) {
        ctx.emit(
          'user.message',
          { content: pending.text, turnId: turn.id, inputId: pending.inputId },
          { ...extra, inputId: pending.inputId }
        )
      }
      if (pending.inputId !== undefined) {
        ctx.emit(
          'submission.absorbed',
          { submissionId: pending.inputId, turnId: turn.id },
          { ...extra, inputId: pending.inputId }
        )
      }
      pending.resolve()
    },
    preInvocation(payload: Record<string, unknown>, turn: Turn): Promise<Reply> | Reply {
      if (steer !== undefined && steer.handout === undefined) {
        steer.handout = {
          route: 'PreInvocation',
          turnId: turn.id,
          firstStep: Math.max(transcript.nextStep, getNumber(payload, 'initialNumSteps') ?? 0),
        }
        return { injectSteps: [{ userMessage: steer.text }] }
      }
      if (payload['invocationNum'] === 0) {
        return queryMailHintDecision(
          { hook_event_name: 'PreInvocation' },
          env,
          'PreInvocation'
        ).then((hint) => {
          const messages = [sessionNote, hint?.hint].filter((text) => text !== undefined)
          sessionNote = undefined
          return messages.length === 0
            ? {}
            : { injectSteps: messages.map((text) => ({ ephemeralMessage: text })) }
        })
      }
      return {}
    },
    async decideStop(
      payload: Record<string, unknown>,
      turn: Turn | undefined,
      startedAt: number,
      onStop?: () => void
    ): Promise<Reply> {
      const mail = await queryMailStopDecision(
        { ...payload, hook_event_name: 'Stop' },
        env,
        MAIL_STOP_QUERY_TIMEOUT_MS
      )
      if (options.isClosed() || turn === undefined) return { decision: 'stop' }
      if (options.active() !== turn) {
        if (
          turn.terminal === 'completed' &&
          turn.latestHook.event === 'Stop' &&
          turn.latestHook.startedAt === startedAt &&
          mail !== undefined
        )
          retainMissedMail(mail.reason)
        return { decision: 'stop' }
      }
      if (turn.latestHook.event !== 'Stop' || turn.latestHook.startedAt !== startedAt) {
        return { decision: 'stop' }
      }
      if (steer !== undefined && steer.handout === undefined) {
        steer.handout = { route: 'Stop', turnId: turn.id, firstStep: transcript.nextStep }
        return { decision: 'continue', reason: steer.text }
      }
      if (mail !== undefined) {
        turn.mailContinuation = { text: mail.reason, firstStep: transcript.nextStep }
        return { decision: 'continue', reason: mail.reason }
      }
      onStop?.()
      return { decision: 'stop' }
    },
    terminalMail(turn: Turn): void {
      if (turn.mailContinuation !== undefined && turn.latestHook.event === 'Stop') {
        retainMissedMail(turn.mailContinuation.text)
      }
    },
    takeSteer(): () => void {
      const pending = steer
      steer = undefined
      return () =>
        pending?.reject(
          withSteerRequiresOwnTurn(
            withDeliveryEvidence(
              new Error('Antigravity turn ended before the steer appeared in its transcript'),
              pending.handout === undefined ? 'not_written' : 'possibly_written'
            )
          )
        )
    },
    close(): void {
      missedMail.length = 0
      steer?.reject(
        withDeliveryEvidence(
          new Error('Antigravity invocation closed with a pending steer'),
          steer.handout === undefined ? 'not_written' : 'possibly_written'
        )
      )
      steer = undefined
    },
  }
}
