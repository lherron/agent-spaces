import { basename, join } from 'node:path'
import type { InputId, InvocationInput, TurnId } from 'spaces-harness-broker-protocol'
import { BrokerErrorCode } from 'spaces-harness-broker-protocol'
import { BrokerError, errorMessage } from '../../errors'
import type { DriverContext } from '../driver'
import { withDeliveryEvidence, withSteerRequiresOwnTurn } from '../driver'
import { type HookListenerHandle, listenForHookEnvelopes } from '../hook-callback/listener'
import { getString } from '../hook-json'
import { inputMarkersIn, markedMessageBody } from '../marked-message'
import { CODEX_DESKTOP_DRIVER_KIND, type CodexDesktopDriverSpec } from './spec'

/** The per-thread socket the overlay's PostToolUse and Stop hook asks for waiting steers. */
export function codexDesktopSteerSocketPath(codexHome: string, threadId: string): string {
  return join(codexHome, 'hrc-desktop', threadId, 'steer.sock')
}

export interface TurnSteerDeps {
  ctx(): DriverContext
  spec(): CodexDesktopDriverSpec
  /** Ingest any new rollout lines, so the running turn and the evidence are current. */
  readRows(): void
  currentTurnId(): TurnId | undefined
  /** An earlier input sits in the native queue and is about to start a turn. */
  nativeTurnPending(): boolean
}

/** A steer whose body a hook wrote into the running turn, as the rollout shows it. */
export interface LandedSteer {
  inputId: InputId
  body: string
}

interface WaitingSteer {
  inputId: InputId
  body: string
  handedOver: () => void
  refuse: (error: unknown) => void
}

/**
 * Steer a turn the desktop app owns.
 *
 * The app runs its threads in a private app-server, so nothing outside it can
 * call `turn/steer`. Codex hooks can add text to a running turn, though: a
 * steer waits here until the thread's next PostToolUse hook, or its Stop hook
 * when no tool call follows, asks for it. The rollout repeats the body with its
 * marker, and only that row settles the steer. A turn that ends without a hook
 * asking gives the steer back to the broker to start its own turn.
 */
export function createTurnSteer(deps: TurnSteerDeps) {
  const waiting = new Map<string, WaitingSteer>()
  const handed = new Map<string, { body: string; turnId: TurnId }>()
  let listener: HookListenerHandle | undefined
  let closed = true

  function notWritten(message: string): BrokerError {
    return withDeliveryEvidence(
      new BrokerError(BrokerErrorCode.InvalidInvocationState, message),
      'not_written'
    )
  }

  function needsOwnTurn(): BrokerError {
    return withSteerRequiresOwnTurn(notWritten('No Codex desktop turn is running to steer'))
  }

  /**
   * Hand every waiting steer to one hook of the running turn. The broker
   * delivers steers one at a time and brings the next as soon as this one is
   * taken, so keep taking until none arrives.
   */
  async function takeForHook(hook: Record<string, unknown>): Promise<{ text: string } | undefined> {
    // A subagent's hooks name its own agent; the steer is for the thread itself.
    if (getString(hook, 'agent_id') !== undefined) return undefined
    const transcript = getString(hook, 'transcript_path')
    if (transcript !== undefined && basename(transcript) !== basename(deps.spec().rolloutPath)) {
      return undefined
    }
    deps.readRows()
    const turnId = deps.currentTurnId()
    if (turnId === undefined || getString(hook, 'turn_id') !== turnId) return undefined
    const bodies: string[] = []
    while (waiting.size > 0) {
      for (const steer of [...waiting.values()]) {
        waiting.delete(steer.inputId)
        handed.set(steer.inputId, { body: steer.body, turnId })
        bodies.push(steer.body)
        steer.handedOver()
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    return bodies.length === 0 ? undefined : { text: bodies.join('\n\n') }
  }

  return {
    async open(socketPath: string | false): Promise<void> {
      closed = false
      if (socketPath === false) return
      try {
        listener = await listenForHookEnvelopes<Record<string, unknown>>(socketPath, (hook) =>
          takeForHook(hook)
        )
      } catch (error) {
        deps.ctx().emit(
          'driver.notice',
          {
            message: `Codex desktop steer socket unavailable; steers wait for the turn to end: ${errorMessage(error)}`,
            code: 'CODEX_DESKTOP_STEER_SOCKET_UNAVAILABLE',
            data: {},
          },
          { driver: { kind: CODEX_DESKTOP_DRIVER_KIND, rawType: 'hook.listen' } }
        )
      }
    },

    async close(): Promise<void> {
      closed = true
      for (const steer of [...waiting.values()]) {
        waiting.delete(steer.inputId)
        steer.refuse(notWritten('Codex desktop observation closed before the steer was delivered'))
      }
      handed.clear()
      const active = listener
      listener = undefined
      await active?.close().catch(() => undefined)
    },

    /** Resolves once a hook takes the steer; the rollout settles it. */
    async steer(input: InvocationInput): Promise<void> {
      const inputId = input.inputId
      if (inputId === undefined) throw notWritten('Desktop steer inputId is required')
      if (closed) throw notWritten('Codex desktop observation is closed')
      deps.readRows()
      if (deps.currentTurnId() === undefined && !deps.nativeTurnPending()) throw needsOwnTurn()
      await new Promise<void>((resolve, reject) => {
        waiting.set(inputId, {
          inputId,
          body: markedMessageBody({ ...input, inputId }),
          handedOver: resolve,
          refuse: reject,
        })
      })
    },

    /** Take back a steer no hook has taken yet. */
    cancel(inputId: string): boolean {
      const steer = waiting.get(inputId)
      if (steer === undefined) return false
      waiting.delete(inputId)
      // The broker records the withdrawal once this returns; releasing the
      // steer after that keeps it from being reported as rejected first.
      setImmediate(() => steer.refuse(notWritten('Steer withdrawn before delivery')))
      return true
    },

    /** Whether a hook has taken the steer and the rollout has not shown it yet. */
    inFlight(inputId: string): boolean {
      return handed.has(inputId)
    },

    /** Steers whose marker this rollout message carries. */
    claimLanded(text: string): LandedSteer[] {
      return inputMarkersIn(text).flatMap((marker) => {
        const steer = handed.get(marker)
        if (steer === undefined) return []
        handed.delete(marker)
        return [{ inputId: marker as InputId, body: steer.body }]
      })
    },

    turnEnded(turnId: TurnId): void {
      // Codex records hook text before the turn ends, so one it never recorded
      // did not land. The hook may have died with the reply in hand.
      for (const [inputId, steer] of [...handed]) {
        if (steer.turnId !== turnId) continue
        handed.delete(inputId)
        const extra = {
          inputId: inputId as InputId,
          turnId,
          driver: { kind: CODEX_DESKTOP_DRIVER_KIND, rawType: 'hook.steer' },
        }
        deps.ctx().emit(
          'driver.notice',
          {
            message: `Codex took steer ${inputId} but the turn ended without recording it`,
            code: 'CODEX_DESKTOP_STEER_UNCONFIRMED',
            data: { inputId },
          },
          extra
        )
        deps
          .ctx()
          .emit(
            'submission.lost',
            { submissionId: inputId, reason: 'turn-correlation-lost' },
            extra
          )
      }
      for (const steer of [...waiting.values()]) {
        waiting.delete(steer.inputId)
        steer.refuse(needsOwnTurn())
      }
    },
  }
}
