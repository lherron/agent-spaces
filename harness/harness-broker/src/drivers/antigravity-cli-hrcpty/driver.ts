import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  InvocationCapabilities,
  InvocationInput,
  TurnId,
} from 'spaces-harness-broker-protocol'
import {
  BrokerErrorCode,
  CONSERVATIVE_LIFECYCLE_CAPABILITIES,
} from 'spaces-harness-broker-protocol'
import { BrokerError } from '../../errors'
import { type HrcptyEventSubscription, HrcptyPtyController } from '../../runtime/hrcpty'
import { TmuxPaneNotQuiescentError } from '../../runtime/tmux'
import type { ApplyInputResult, Driver, DriverContext } from '../driver'
import { hasChildHarnessProcess, withDeliveryEvidence, withSteerRequiresOwnTurn } from '../driver'
import { ANTIGRAVITY_CLI_HRCPTY_AUTHORITY } from '../evidence-authority'
import {
  type HookListenerHandle,
  buildHookSocketPath,
  listenForHookEnvelopes,
} from '../hook-callback/listener'
import { extractText } from '../tmux-shared'
import {
  CONVERSATION_TITLE_ENV,
  createAntigravityTitleSync,
  extractGeminiDir,
} from './conversation-title'
import { type AntigravityHookEnvelope, WORKSPACE_MISMATCH } from './hook-bridge'
import { createAntigravityHookEvents } from './hook-events'
import {
  holdsTerminalReplyRemnant,
  isAntigravityRecoveryMenu,
  selectAntigravityInput,
} from './input-box'
import { ANTIGRAVITY_DRIVER_KIND, buildAntigravityLaunch } from './launch'

const DEFAULT_READY_TIMEOUT_MS = 30_000
// agy looks up the account's plan between the failed turn and the menu.
const RECOVERY_MENU_WAIT_MS = 5_000
const RECOVERY_MENU_POLL_MS = 100
const REMOTE_CONTROL_ENV = 'HARNESS_BROKER_REMOTE_CONTROL'
const REMOTE_CONTROL_FALLBACK_DELAY_MS = 20_000

const CAPABILITIES: InvocationCapabilities = {
  admission: { classes: ['steer', 'queue', 'exclusive', 'preempt'] },
  bracketMintingMode: 'harness-evidence',
  queue: { cancelHarnessLocal: false },
  preempt: { mode: 'quiescence' },
  steer: { landingEvidence: 'transcript' },
  interrupt: { landingEvidence: 'ack' },
  input: {
    user: true,
    steer: true,
    appendContext: false,
    localImages: false,
    fileRefs: false,
    queue: true,
  },
  turns: { concurrency: 'single', interrupt: 'process' },
  continuation: { supported: true, provider: 'google', keyKind: 'conversation' },
  events: { assistantDeltas: false, toolCalls: true, usage: true, diagnostics: true },
  control: { stop: true, dispose: true, attach: true, driverAttachExistingSurface: false },
  lifecycle: CONSERVATIVE_LIFECYCLE_CAPABILITIES,
}

export function createAntigravityHrcptyDriver(
  ipcDir: string = join(tmpdir(), 'harness-broker'),
  attachToken?: string
): Driver {
  let hooks: ReturnType<typeof createAntigravityHookEvents> | undefined
  let controller: HrcptyPtyController | undefined
  let listener: HookListenerHandle | undefined
  let delivery = Promise.resolve()
  let stopChild: Promise<void> | undefined
  let interruptRequest: { turn: TurnId; sent: Promise<void> } | undefined
  // hrc-pty keeps the pane after its child exits (remain-on-exit) and ends only
  // when HRC ends the lease. agy exiting on its own is reported here as the
  // invocation exiting, as the Claude paths do; a clean exit is a user quit.
  let childEvents: HrcptyEventSubscription | undefined
  let remoteControlTimer: ReturnType<typeof setTimeout> | undefined
  let stopping = false

  function requireController(): HrcptyPtyController {
    if (controller === undefined) {
      throw withDeliveryEvidence(
        new BrokerError(BrokerErrorCode.InvalidInvocationState, 'Antigravity is not running'),
        'not_written'
      )
    }
    return controller
  }

  function serializeDelivery<T>(work: () => Promise<T>): Promise<T> {
    const pending = delivery.then(work)
    delivery = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  /** Close agy's quota or credits menu, which otherwise holds every later input. */
  async function closeRecoveryMenu(pty: HrcptyPtyController, waitMs = 0): Promise<void> {
    const deadline = Date.now() + waitMs
    for (;;) {
      const snapshot = await pty.captureInputSnapshot()
      if (snapshot !== undefined && isAntigravityRecoveryMenu(snapshot)) {
        await pty.sendNamedKey('Escape')
        return
      }
      if (stopping || Date.now() >= deadline) return
      await new Promise((resolve) => setTimeout(resolve, RECOVERY_MENU_POLL_MS))
    }
  }

  async function paste(pty: HrcptyPtyController, text: string): Promise<void> {
    await closeRecoveryMenu(pty)
    const snapshot = await pty.captureInputSnapshot()
    if (snapshot !== undefined && holdsTerminalReplyRemnant(snapshot)) {
      await pty.sendNamedKey('C-u')
    }
    if (!(await pty.waitForInputReady(selectAntigravityInput, DEFAULT_READY_TIMEOUT_MS))) {
      throw await pty.inputBoxRefusal(selectAntigravityInput)
    }
    await pty.sendPastedLine(text, { selectInput: selectAntigravityInput })
  }

  async function dispose(): Promise<void> {
    stopping = true
    if (remoteControlTimer !== undefined) {
      clearTimeout(remoteControlTimer)
      remoteControlTimer = undefined
    }
    childEvents?.close()
    childEvents = undefined
    hooks?.close()
    hooks = undefined
    const pty = controller
    controller = undefined
    await stopChild
    pty?.close()
    await listener?.close()
    listener = undefined
  }

  function submitMissedMail(ctx: DriverContext, text: string): void {
    void serializeDelivery(async () => {
      try {
        await paste(requireController(), text)
      } catch (error) {
        if (controller === undefined) return
        ctx.emit('diagnostic', {
          level: 'error',
          source: 'driver',
          message: `Could not submit Antigravity mail after a missed Stop reply: ${String(error)}`,
        })
      }
    })
  }

  return {
    kind: ANTIGRAVITY_DRIVER_KIND,
    version: '0.1.0',
    bracketMintingMode: 'harness-evidence',
    cancelPendingOwnTurnOnForeignTurn: true,
    nativeSourceKind: 'provider-jsonl',
    evidenceAuthority: ANTIGRAVITY_CLI_HRCPTY_AUTHORITY,
    preemptMode: 'quiescence',
    steerLandingEvidence: 'transcript',
    resolvesSteerAtActuation: true,
    interruptLandingEvidence: 'ack',
    capabilities: () => CAPABILITIES,

    async start(spec, ctx) {
      const lease = ctx.runtime?.terminalSurface
      if (!hasChildHarnessProcess(spec) || lease?.kind !== 'hrcpty' || lease.ownership !== 'hrc') {
        throw new BrokerError(
          BrokerErrorCode.DispatchValidationFailed,
          'antigravity-cli-hrcpty requires a child process and an HRC-owned hrcpty lease'
        )
      }
      const pty = new HrcptyPtyController({
        socketPath: lease.socketPath,
        allowedOps: lease.allowedOps,
        ...(attachToken === undefined ? {} : { token: async () => attachToken }),
      })
      controller = pty

      const startup = Promise.withResolvers<void>()
      let started = false
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        const hello = await pty.hello()
        const runtimeId = spec.correlation?.['runtimeId']
        const callbackSocket = buildHookSocketPath(ipcDir, 'agy-hooks', {
          invocationId: ctx.invocationId,
          runtimeId,
        })
        const launch = buildAntigravityLaunch(spec, ctx, callbackSocket, hello.size)
        const driver = { kind: ANTIGRAVITY_DRIVER_KIND }
        const child: { pid?: number } = {}
        const title =
          launch.env[CONVERSATION_TITLE_ENV]?.trim() ||
          launch.env['ASP_HANDLE']?.trim() ||
          undefined
        const titleSync = createAntigravityTitleSync({
          geminiDir: extractGeminiDir(spec.process.args),
          title,
          getChildPid: () => child.pid,
          onDiagnostic: (message) =>
            ctx.emit('diagnostic', { level: 'debug', source: 'driver', message }),
        })
        const remoteControlEnabled = launch.env[REMOTE_CONTROL_ENV] === '1'
        const hasInitialPrompt =
          typeof spec.launch?.initialPrompt === 'string' && spec.launch.initialPrompt.length > 0
        let remoteControlRequested = false
        const enableRemoteControl = (): void => {
          if (
            !remoteControlEnabled ||
            remoteControlRequested ||
            stopping ||
            controller === undefined
          ) {
            return
          }
          remoteControlRequested = true
          if (remoteControlTimer !== undefined) {
            clearTimeout(remoteControlTimer)
            remoteControlTimer = undefined
          }
          void serializeDelivery(async () => {
            if (stopping || controller === undefined) return
            try {
              await paste(requireController(), '/remote-control on')
            } catch (error) {
              if (stopping || controller === undefined) return
              ctx.emit('diagnostic', {
                level: 'warn',
                source: 'driver',
                message: `Could not enable Antigravity remote control: ${String(error)}`,
              })
            }
          })
        }
        const hookEvents = createAntigravityHookEvents({
          ctx,
          env: launch.env,
          sessionNote: spec.launch?.sessionNote,
          callbackSocket,
          titleSync,
          onTurnSettled: enableRemoteControl,
          // Queued ahead of any retry, so nothing is pasted just before the
          // menu covers the box.
          onTurnFailed: () => {
            void serializeDelivery(async () => {
              try {
                await closeRecoveryMenu(requireController(), RECOVERY_MENU_WAIT_MS)
              } catch (error) {
                if (stopping || controller === undefined) return
                ctx.emit('diagnostic', {
                  level: 'warn',
                  source: 'driver',
                  message: `Could not close the Antigravity recovery menu: ${String(error)}`,
                })
              }
            })
          },
          onReady: (rawType, provenance) => {
            ctx.emit(
              'invocation.ready',
              { state: 'ready' },
              {
                driver: { ...driver, rawType },
                provenance,
              }
            )
            startup.resolve()
          },
          onWorkspaceMismatch: () => {
            stopping = true
            stopChild = pty.signal('TERM').catch((error: unknown) => {
              ctx.emit('diagnostic', {
                level: 'warn',
                source: 'driver',
                message: `Could not stop Antigravity after ${WORKSPACE_MISMATCH}: ${String(error)}`,
              })
            })
            void stopChild.then(dispose)
            startup.resolve()
          },
          onMissedMail: (text) => submitMissedMail(ctx, text),
        })
        hooks = hookEvents
        listener = await listenForHookEnvelopes<AntigravityHookEnvelope>(
          callbackSocket,
          hookEvents.accept
        )
        ctx.emit(
          'invocation.started',
          {
            command: spec.process.command,
            args: spec.process.args,
            cwd: spec.process.cwd,
          },
          { driver }
        )
        ctx.emit(
          'terminal.surface.reported',
          {
            kind: 'hrcpty-socket',
            socketPath: lease.socketPath,
          },
          { driver }
        )
        let exitedEarly: { code: number | null; signal: number | null } | undefined
        const onChildExit = (code: number | null, signal: number | null): void => {
          if (stopping) return
          if (!started) {
            startup.reject(
              new Error(`Antigravity exited during startup (code ${code}, signal ${signal})`)
            )
            return
          }
          stopping = true
          ctx.emit(
            'driver.notice',
            {
              message: 'Antigravity exited; reporting the invocation exited',
              code: 'ANTIGRAVITY_CHILD_EXITED',
              data: { pid: child.pid, code, signal },
            },
            { driver: { ...driver, rawType: 'child.exited' } }
          )
          if (code === 0 && signal === null) {
            // A clean exit is the user leaving (/quit), as Claude's SessionEnd
            // prompt_input_exit: HRC then reaps the lease and closes the pane.
            ctx.emit(
              'continuation.cleared',
              { reason: 'prompt_input_exit' },
              { driver: { ...driver, rawType: 'child.exited' } }
            )
          }
          ctx.emit(
            'invocation.exited',
            { exitCode: code, signal: signal === null ? null : String(signal) },
            { driver: { ...driver, rawType: 'child.exited' } }
          )
          void dispose()
        }
        childEvents = await pty.subscribeEvents((event) => {
          if (event.method !== 'child.exited') return
          const params = event.params as { pid: number; code: number | null; signal: number | null }
          if (child.pid === undefined) {
            exitedEarly = { code: params.code, signal: params.signal }
            return
          }
          if (params.pid === child.pid) onChildExit(params.code, params.signal)
        })
        child.pid = (await pty.spawn(launch)).pid
        if (exitedEarly !== undefined) onChildExit(exitedEarly.code, exitedEarly.signal)
        timeout = setTimeout(
          () =>
            startup.reject(
              new Error(
                'Antigravity neither reported idle nor opened a turn before the startup deadline'
              )
            ),
          spec.process.limits?.startupTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
        )
        await startup.promise
        started = true
        if (remoteControlEnabled) {
          if (!hasInitialPrompt) {
            enableRemoteControl()
          } else {
            remoteControlTimer = setTimeout(() => {
              remoteControlTimer = undefined
              if (hooks?.activeTurn === undefined) enableRemoteControl()
            }, REMOTE_CONTROL_FALLBACK_DELAY_MS)
            remoteControlTimer.unref?.()
          }
        }
        return { ok: true }
      } catch (error) {
        await dispose()
        throw error
      } finally {
        clearTimeout(timeout)
      }
    },

    applyInputNow(input: InvocationInput): Promise<ApplyInputResult> {
      return serializeDelivery(async () => {
        const pty = requireController()
        const text = extractText(input)
        const events = hooks
        const turnId = events?.prepareDelivery(text, input.inputId)
        try {
          await paste(pty, text)
        } catch (error) {
          const evidence =
            error instanceof TmuxPaneNotQuiescentError && error.phase === 'before_paste'
              ? 'not_written'
              : 'possibly_written'
          if (turnId !== undefined && evidence === 'not_written') events?.clearDelivery(turnId)
          throw withDeliveryEvidence(error, evidence)
        }
        return { turnId }
      })
    },

    async applySteerNow(input): Promise<void> {
      requireController()
      if (hooks?.activeTurn === undefined) {
        throw withSteerRequiresOwnTurn(
          withDeliveryEvidence(new Error('Antigravity has no open turn to steer'), 'not_written')
        )
      }
      return hooks.holdSteer(extractText(input), input.inputId)
    },

    async interrupt() {
      const turn = hooks?.activeTurn
      if (turn === undefined || controller === undefined) {
        return { accepted: false, effect: 'no_active_turn' }
      }
      if (turn !== interruptRequest?.turn) {
        interruptRequest = { turn, sent: controller.interrupt() }
      }
      await interruptRequest.sent
      return { accepted: true, effect: 'turn_interrupted' }
    },

    async stop() {
      stopping = true
      // Outside the workspace guard, HRC owns the child and supervisor lease.
      await dispose()
      return { accepted: true, state: 'exited' }
    },

    dispose,
  }
}
