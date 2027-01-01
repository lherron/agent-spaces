import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  EventProvenance,
  InputId,
  InvocationCapabilities,
  InvocationEventEnvelope,
  InvocationInput,
  TurnId,
} from 'spaces-harness-broker-protocol'
import {
  BrokerErrorCode,
  CONSERVATIVE_LIFECYCLE_CAPABILITIES,
} from 'spaces-harness-broker-protocol'
import type { CapturedRecord } from '../../capture/capture-gate'
import { BrokerError } from '../../errors'
import { type HrcptyEventSubscription, HrcptyPtyController } from '../../runtime/hrcpty'
import { TmuxPaneNotQuiescentError } from '../../runtime/tmux'
import type { TmuxHelperLauncher } from '../../runtime/tmux-launch-exec'
import type { ApplyInputResult, Driver } from '../driver'
import { hasChildHarnessProcess, withDeliveryEvidence } from '../driver'
import { MUSE_CLI_HRCPTY_AUTHORITY } from '../evidence-authority'
import {
  type HookListenerHandle,
  buildHookSocketPath,
  getInvocationRuntimeId,
  listenForHookEnvelopes,
} from '../hook-callback/listener'
import { getString } from '../hook-json'
import { createJsonlByteOffsetTailer } from '../jsonl-byte-tailer'
import { queryMailHintDecision, queryMailStopDecision } from '../mail-stop-gate'
import {
  createMuseSessionLogNormalizer,
  parseMuseSessionLine,
} from '../muse-session-log/log-events'
import { discoverMuseSessionLog } from '../muse-session-log/transcript'
import { normalizePastedPrompt, takeMatchingDeliveries } from '../prompt-normalize'
import { extractText } from '../tmux-shared'
import { createTranscriptWakeup } from '../transcript-wakeup'
import { MUSE_HOOK_EVENTS, MUSE_HOOK_GENERATION, type MuseHookEnvelope } from './hook-bridge'
import { selectMuseInput } from './input-box'
import { MUSE_CLI_HRCPTY_DRIVER_KIND, buildMuseHrcptyLaunch } from './launch'

const MUSE_CLI_HRCPTY_DRIVER_VERSION = '0.1.0'
const DEFAULT_READY_TIMEOUT_MS = 30_000
// Spec §6.2: on a session's first submission muse hides the box for ~4 s while
// opening the session, longer than the default 1.5 s confirmation.
const SUBMIT_TIMEOUT_MS = 10_000
const MAIL_STOP_QUERY_TIMEOUT_MS = 2_000
const SESSION_DISCOVERY_POLL_MS = 100
const LOG_SAFETY_POLL_MS = 250
const READY_POLL_MS = 100

const REGISTERED_HOOK_EVENTS: ReadonlySet<string> = new Set(MUSE_HOOK_EVENTS)

const CAPABILITIES: InvocationCapabilities = {
  admission: { classes: ['steer', 'queue', 'exclusive', 'preempt'] },
  bracketMintingMode: 'harness-evidence',
  queue: { cancelHarnessLocal: false },
  preempt: { mode: 'quiescence' },
  steer: { landingEvidence: 'transcript' },
  interrupt: { landingEvidence: 'transcript' },
  input: {
    user: true,
    steer: true,
    appendContext: false,
    localImages: false,
    fileRefs: false,
    queue: true,
  },
  turns: { concurrency: 'single', interrupt: 'process' },
  continuation: { supported: true, provider: 'meta', keyKind: 'session' },
  events: { assistantDeltas: false, toolCalls: true, usage: true, diagnostics: true },
  control: { stop: true, dispose: true, attach: true, driverAttachExistingSurface: false },
  lifecycle: CONSERVATIVE_LIFECYCLE_CAPABILITIES,
}

type PendingDelivery = {
  text: string
  normalized: string
  inputId: InputId | undefined
}

function sourceTimeFromRecordedAt(recordedAt: number | undefined): string | undefined {
  if (recordedAt === undefined || !Number.isFinite(recordedAt) || recordedAt <= 0) return undefined
  const ms = recordedAt > 1e14 ? Math.floor(recordedAt / 1_000) : recordedAt
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function createMuseCliHrcptyDriver(
  ipcDir: string = join(tmpdir(), 'harness-broker'),
  helperLauncher?: TmuxHelperLauncher | undefined,
  attachToken?: string | undefined
): Driver {
  let controller: HrcptyPtyController | undefined
  let listener: HookListenerHandle | undefined
  let childEvents: HrcptyEventSubscription | undefined
  let discoveryTimer: ReturnType<typeof setInterval> | undefined
  let safetyPollTimer: ReturnType<typeof setInterval> | undefined
  let readyPollTimer: ReturnType<typeof setInterval> | undefined
  let wakeup: ReturnType<typeof createTranscriptWakeup> | undefined
  let delivery = Promise.resolve()
  let activeTurnId: TurnId | undefined
  let interruptRequest: { turn: TurnId; sent: Promise<void> } | undefined
  let stopping = false
  const pendingDeliveries: PendingDelivery[] = []

  function requireController(): HrcptyPtyController {
    if (controller === undefined) {
      throw withDeliveryEvidence(
        new BrokerError(BrokerErrorCode.InvalidInvocationState, 'Muse is not running'),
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

  async function paste(pty: HrcptyPtyController, text: string): Promise<void> {
    if (!(await pty.waitForInputReady(selectMuseInput, DEFAULT_READY_TIMEOUT_MS))) {
      throw await pty.inputBoxRefusal(selectMuseInput)
    }
    await pty.sendPastedLine(text, {
      selectInput: selectMuseInput,
      submitTimeoutMs: SUBMIT_TIMEOUT_MS,
    })
  }

  function clearTimers(): void {
    if (discoveryTimer !== undefined) {
      clearInterval(discoveryTimer)
      discoveryTimer = undefined
    }
    if (safetyPollTimer !== undefined) {
      clearInterval(safetyPollTimer)
      safetyPollTimer = undefined
    }
    if (readyPollTimer !== undefined) {
      clearInterval(readyPollTimer)
      readyPollTimer = undefined
    }
  }

  async function dispose(): Promise<void> {
    stopping = true
    clearTimers()
    childEvents?.close()
    childEvents = undefined
    wakeup?.close()
    wakeup = undefined
    activeTurnId = undefined
    interruptRequest = undefined
    pendingDeliveries.length = 0
    const pty = controller
    controller = undefined
    pty?.close()
    await listener?.close()
    listener = undefined
  }

  function submitSerialized(input: InvocationInput): Promise<void> {
    return serializeDelivery(async () => {
      const pty = requireController()
      const text = extractText(input)
      const entry: PendingDelivery = {
        text,
        normalized: normalizePastedPrompt(text),
        inputId: input.inputId,
      }
      pendingDeliveries.push(entry)
      try {
        await paste(pty, text)
      } catch (error) {
        const evidence =
          error instanceof TmuxPaneNotQuiescentError && error.phase === 'before_paste'
            ? 'not_written'
            : 'possibly_written'
        if (evidence === 'not_written') {
          const index = pendingDeliveries.indexOf(entry)
          if (index >= 0) pendingDeliveries.splice(index, 1)
        }
        throw withDeliveryEvidence(error, evidence)
      }
    })
  }

  return {
    kind: MUSE_CLI_HRCPTY_DRIVER_KIND,
    version: MUSE_CLI_HRCPTY_DRIVER_VERSION,
    bracketMintingMode: 'harness-evidence',
    cancelPendingOwnTurnOnForeignTurn: true,
    nativeSourceKind: 'provider-jsonl',
    evidenceAuthority: MUSE_CLI_HRCPTY_AUTHORITY,
    preemptMode: 'quiescence',
    steerLandingEvidence: 'transcript',
    interruptLandingEvidence: 'transcript',
    capabilities: () => CAPABILITIES,

    async start(spec, ctx) {
      const lease = ctx.runtime?.terminalSurface
      if (!hasChildHarnessProcess(spec) || lease?.kind !== 'hrcpty' || lease.ownership !== 'hrc') {
        throw new BrokerError(
          BrokerErrorCode.DispatchValidationFailed,
          'muse-cli-hrcpty requires a child process and an HRC-owned hrcpty lease'
        )
      }

      stopping = false
      activeTurnId = undefined
      interruptRequest = undefined
      pendingDeliveries.length = 0

      const pty = new HrcptyPtyController({
        socketPath: lease.socketPath,
        allowedOps: lease.allowedOps,
        ...(attachToken === undefined ? {} : { token: async () => attachToken }),
      })
      controller = pty

      const startup = Promise.withResolvers<void>()
      let started = false
      let ready = false
      let timeout: ReturnType<typeof setTimeout> | undefined

      try {
        const hello = await pty.hello()
        const runtimeId = getInvocationRuntimeId(spec)
        const callbackSocket = buildHookSocketPath(ipcDir, 'muse-hooks', {
          invocationId: ctx.invocationId,
          runtimeId,
        })
        const built = await buildMuseHrcptyLaunch(spec, ctx, {
          callbackSocket,
          runtimeId,
          size: hello.size,
          helperLauncher,
        })

        const driver = { kind: MUSE_CLI_HRCPTY_DRIVER_KIND }
        const child: { pid?: number } = {}
        const initialPrompt = spec.launch?.initialPrompt
        // Joins the resumed conversation with its first prompt, once.
        let sessionNote = spec.launch?.sessionNote
        const hasInitialPrompt = typeof initialPrompt === 'string' && initialPrompt.length > 0
        const normalizer = createMuseSessionLogNormalizer({
          invocationId: ctx.invocationId,
          now: () => new Date(),
          driverKind: MUSE_CLI_HRCPTY_DRIVER_KIND,
          continuationProvider: 'meta',
        })
        const tailer = createJsonlByteOffsetTailer()
        const turnInputIds = new Map<TurnId, InputId | undefined>()
        let humanSubmissions = 0
        let boundSessionId: string | undefined
        let boundAt = 0
        let boundSessionEnded = false
        let logPath: string | undefined
        // Rows of a log created before this moment are another turn's history.
        let historyBefore = built.isResume ? Number.POSITIVE_INFINITY : 0

        function markReady(rawType: string, provenance?: EventProvenance): void {
          if (ready) return
          ready = true
          if (readyPollTimer !== undefined) {
            clearInterval(readyPollTimer)
            readyPollTimer = undefined
          }
          ctx.emit(
            'invocation.ready',
            { state: 'ready' },
            {
              driver: { ...driver, rawType },
              ...(provenance !== undefined ? { provenance } : {}),
            }
          )
          startup.resolve()
        }

        function takeDeliveries(prompt: string | undefined): PendingDelivery[] {
          return takeMatchingDeliveries(
            pendingDeliveries,
            prompt,
            ({ matchKind, candidateCount }) => {
              ctx.emit('diagnostic', {
                level: 'warn',
                source: 'driver',
                message:
                  matchKind === 'exact'
                    ? 'Muse prompt matches multiple identical pending deliveries; attribution left pending'
                    : 'Muse prompt matches multiple pending deliveries equally; attribution left pending',
                data: { matchKind, candidateCount },
              })
            }
          )
        }

        function emitTurnStarted(
          event: InvocationEventEnvelope<'turn.started'>,
          baseExtra: Record<string, unknown>,
          provenance: EventProvenance | undefined
        ): void {
          const payload = event.payload
          const turnId = event.turnId ?? payload.turnId
          activeTurnId = turnId
          if (!ready) markReady(event.driver?.rawType ?? 'turn.open', provenance)
          const matched = takeDeliveries(payload.prompt)
          const primary = matched[0]
          turnInputIds.set(turnId, primary?.inputId)
          const turnExtra = {
            ...baseExtra,
            turnId,
            ...(primary?.inputId !== undefined ? { inputId: primary.inputId } : {}),
          }
          ctx.emit(
            'turn.started',
            {
              ...payload,
              source: 'hook-observed',
              ...(primary?.inputId !== undefined ? { inputId: primary.inputId } : {}),
            },
            turnExtra
          )
          // Every executed turn names its submission (spec §6.2, commit 6f8baa6e):
          // a birth prompt, human-typed prompt, or background wake gets a minted id.
          ctx.emit(
            'submission.executed',
            {
              submissionId:
                primary?.inputId ?? `human_submission_${ctx.invocationId}_${++humanSubmissions}`,
              turnId,
            },
            turnExtra
          )
          for (const extraDelivery of matched.slice(1)) {
            if (extraDelivery.inputId !== undefined) {
              ctx.emit(
                'submission.absorbed',
                { submissionId: extraDelivery.inputId, turnId },
                { ...baseExtra, turnId, inputId: extraDelivery.inputId }
              )
            }
          }
        }

        function emitUserMessage(
          event: InvocationEventEnvelope<'user.message'>,
          baseExtra: Record<string, unknown>
        ): void {
          const payload = event.payload
          const turnId = event.turnId ?? payload.turnId
          if (event.driver?.rawType === 'run:inbox_item_drained' && turnId !== undefined) {
            const absorbed = takeDeliveries(payload.content)
            const primaryInputId = absorbed[0]?.inputId
            ctx.emit(
              'user.message',
              {
                ...payload,
                ...(primaryInputId !== undefined ? { inputId: primaryInputId } : {}),
              },
              {
                ...baseExtra,
                turnId,
                ...(primaryInputId !== undefined ? { inputId: primaryInputId } : {}),
              }
            )
            for (const item of absorbed) {
              if (item.inputId !== undefined) {
                ctx.emit(
                  'submission.absorbed',
                  { submissionId: item.inputId, turnId },
                  { ...baseExtra, turnId, inputId: item.inputId }
                )
              }
            }
            return
          }
          const openingInputId = turnId !== undefined ? turnInputIds.get(turnId) : undefined
          ctx.emit(
            'user.message',
            {
              ...payload,
              ...(openingInputId !== undefined ? { inputId: openingInputId } : {}),
            },
            {
              ...baseExtra,
              ...(openingInputId !== undefined ? { inputId: openingInputId } : {}),
            }
          )
        }

        function emitNormalizedEvent(
          event: InvocationEventEnvelope,
          provenance: EventProvenance | undefined,
          sourceTime: string | undefined
        ): void {
          const baseExtra = {
            ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.driver !== undefined ? { driver: event.driver } : {}),
            ...(provenance !== undefined ? { provenance } : {}),
            ...(sourceTime !== undefined ? { sourceTime } : {}),
          }
          if (event.type === 'turn.started') {
            emitTurnStarted(event, baseExtra, provenance)
            return
          }
          if (event.type === 'user.message') {
            emitUserMessage(event, baseExtra)
            return
          }
          if (event.type === 'turn.completed' || event.type === 'turn.interrupted') {
            const turnId = event.turnId ?? event.payload.turnId
            if (activeTurnId === turnId) activeTurnId = undefined
            if (interruptRequest?.turn === turnId) interruptRequest = undefined
            turnInputIds.delete(turnId)
          }
          ctx.emit(event.type, event.payload, baseExtra)
        }

        function drainLog(): void {
          const activePath = logPath
          if (activePath === undefined) return
          tailer.readNewLines((line, cursor) => {
            const records = parseMuseSessionLine(line)
            if (records.length === 0) return
            if (records.some((record) => record.payloadType === 'session.end')) {
              boundSessionEnded = true
            }
            const first = records[0]
            if (first === undefined) return
            if (ctx.capture !== undefined) {
              ctx.capture.ingest(
                {
                  provider: 'meta',
                  driverKind: MUSE_CLI_HRCPTY_DRIVER_KIND,
                  sourceKind: 'provider-jsonl',
                  sourceKey: activePath,
                  nativeType: first.payloadType,
                  rawBytes: Buffer.from(line),
                  sourceCursor: { byteOffset: cursor.byteOffset, line: cursor.line },
                },
                (captured: CapturedRecord) => {
                  const provenance = captured.provenance()
                  let emitted = 0
                  for (const record of records) {
                    const sourceTime = sourceTimeFromRecordedAt(record.recordedAt)
                    for (const event of normalizer.normalizeRecord(record)) {
                      emitNormalizedEvent(event, provenance, sourceTime)
                      emitted += 1
                    }
                  }
                  return { disposition: emitted > 0 ? 'normalized' : 'ignored-known' }
                }
              )
            } else {
              for (const record of records) {
                const sourceTime = sourceTimeFromRecordedAt(record.recordedAt)
                for (const event of normalizer.normalizeRecord(record)) {
                  emitNormalizedEvent(event, undefined, sourceTime)
                }
              }
            }
          })
        }

        const logWakeup = createTranscriptWakeup({
          onChange: () => {
            if (!stopping) drainLog()
          },
          onLost: (path, detail) => {
            ctx.emit('diagnostic', {
              level: 'warn',
              source: 'driver',
              message: `Muse session log watch lost (${path}): ${detail}; falling back to poll`,
            })
          },
        })
        wakeup = logWakeup

        function ensureSafetyPoll(): void {
          if (safetyPollTimer !== undefined || stopping) return
          safetyPollTimer = setInterval(() => {
            if (!stopping) drainLog()
          }, LOG_SAFETY_POLL_MS)
          safetyPollTimer.unref?.()
        }

        function tryAttachSessionLog(): boolean {
          if (logPath !== undefined || boundSessionId === undefined) return logPath !== undefined
          const found = discoverMuseSessionLog(built.museDataDir, undefined, boundSessionId)
          if (found === undefined) return false
          logPath = found
          if (discoveryTimer !== undefined) {
            clearInterval(discoveryTimer)
            discoveryTimer = undefined
          }
          const startAtEnd = statSync(found).birthtimeMs < historyBefore
          tailer.retarget(found, startAtEnd ? { startAtEnd: true } : undefined)
          logWakeup.select(found)
          ensureSafetyPoll()
          if (!startAtEnd) drainLog()
          return true
        }

        function bindSession(sessionId: string | undefined): void {
          if (sessionId === undefined || sessionId.length === 0) return
          if (boundSessionId !== undefined) {
            if (sessionId !== boundSessionId) drainLog()
            if (sessionId === boundSessionId || !boundSessionEnded) {
              if (logPath === undefined) tryAttachSessionLog()
              return
            }
            // `/clear` or `/resume` in the TUI ends this session and opens
            // another. Only an ended session is left, so hooks fired under any
            // other id cannot move the seat.
            logPath = undefined
            historyBefore = boundAt
          }
          boundSessionId = sessionId
          boundAt = Date.now()
          boundSessionEnded = false
          if (tryAttachSessionLog()) return
          if (discoveryTimer === undefined && !stopping) {
            discoveryTimer = setInterval(() => {
              if (stopping) return
              tryAttachSessionLog()
            }, SESSION_DISCOVERY_POLL_MS)
            discoveryTimer.unref?.()
          }
        }

        // On resume, bind the existing session log BEFORE spawn so we snapshot
        // its EOF before Muse appends any new turn records (spec §6.1).
        if (built.isResume) {
          const resumeKey =
            spec.continuation?.key ??
            (spec.process.args[0] === 'resume' ? spec.process.args[1] : undefined)
          bindSession(resumeKey)
        }

        function matchesHook(envelope: MuseHookEnvelope): boolean {
          return (
            envelope.invocationId === ctx.invocationId &&
            envelope.runtimeId === runtimeId &&
            envelope.generation === MUSE_HOOK_GENERATION &&
            envelope.callbackSocket === callbackSocket &&
            REGISTERED_HOOK_EVENTS.has(envelope.event)
          )
        }

        listener = await listenForHookEnvelopes<MuseHookEnvelope>(
          callbackSocket,
          async (envelope) => {
            if (stopping || !matchesHook(envelope)) return undefined
            bindSession(getString(envelope.payload, 'session_id'))
            drainLog()
            if (envelope.event === 'SessionStart') return {}
            if (envelope.event === 'UserPromptSubmit') {
              const hint = await queryMailHintDecision(
                { ...envelope.payload, hook_event_name: 'UserPromptSubmit' },
                built.gateEnv,
                'UserPromptSubmit'
              )
              const context = [sessionNote, hint?.hint].filter((text) => text !== undefined)
              sessionNote = undefined
              if (context.length === 0) return {}
              return {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: context.join('\n\n'),
                },
              }
            }
            if (envelope.event === 'Stop') {
              const decision = await queryMailStopDecision(
                { ...envelope.payload, hook_event_name: 'Stop' },
                built.gateEnv,
                MAIL_STOP_QUERY_TIMEOUT_MS
              )
              if (decision === undefined) return {}
              return { decision: 'block', reason: decision.reason }
            }
            return {}
          }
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
            startup.reject(new Error(`Muse exited during startup (code ${code}, signal ${signal})`))
            return
          }
          // Drain any final records Muse flushed before exiting.
          drainLog()
          stopping = true
          ctx.emit(
            'driver.notice',
            {
              message: 'Muse exited; reporting the invocation exited',
              code: 'MUSE_CHILD_EXITED',
              data: { pid: child.pid, code, signal },
            },
            { driver: { ...driver, rawType: 'child.exited' } }
          )
          if (code === 0 && signal === null) {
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

        child.pid = (await pty.spawn(built.spawnRequest)).pid
        if (exitedEarly !== undefined) onChildExit(exitedEarly.code, exitedEarly.signal)

        // Spec §6.2: a fresh seat without a launch prompt (or any resumed seat)
        // is ready when the input box is empty with the cursor in it; a fresh
        // seat born with a launch prompt is ready when that turn opens in the
        // session log.
        if (built.isResume || !hasInitialPrompt) {
          let checking = false
          const checkBox = (): void => {
            if (checking || ready || stopping) return
            checking = true
            void pty
              .captureInputSnapshot()
              .then((snapshot) => {
                if (ready || stopping || snapshot === undefined) return
                if (selectMuseInput(snapshot).empty) markReady('input.ready')
              })
              .catch(() => undefined)
              .finally(() => {
                checking = false
              })
          }
          readyPollTimer = setInterval(checkBox, READY_POLL_MS)
          readyPollTimer.unref?.()
          checkBox()
        }

        timeout = setTimeout(
          () =>
            startup.reject(
              new Error(
                built.isResume || !hasInitialPrompt
                  ? 'Muse input box did not become ready before the startup deadline'
                  : 'Muse did not open its initial turn before the startup deadline'
              )
            ),
          spec.process.limits?.startupTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
        )

        await startup.promise
        clearTimeout(timeout)
        timeout = undefined

        // Spec §4.3: `muse resume` accepts no prompt; once the resumed box is
        // ready, the driver types `launch.initialPrompt` as the first message.
        if (built.isResume && hasInitialPrompt) {
          await serializeDelivery(() => paste(requireController(), initialPrompt))
        }

        started = true
        return { ok: true }
      } catch (error) {
        await dispose()
        throw error
      } finally {
        clearTimeout(timeout)
      }
    },

    async applyInputNow(input: InvocationInput): Promise<ApplyInputResult> {
      await submitSerialized(input)
      return {}
    },

    async applySteerNow(input: InvocationInput): Promise<void> {
      await submitSerialized(input)
    },

    async interrupt() {
      const turn = activeTurnId
      if (turn === undefined || controller === undefined) {
        return { accepted: false, effect: 'no_active_turn' }
      }
      if (turn !== interruptRequest?.turn) {
        interruptRequest = { turn, sent: controller.sendNamedKey('Escape') }
      }
      await interruptRequest.sent
      return { accepted: true, effect: 'turn_interrupted' }
    },

    async stop() {
      stopping = true
      await dispose()
      return { accepted: true, state: 'exited' }
    },

    dispose,
  }
}
