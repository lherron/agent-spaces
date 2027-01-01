import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  EventProvenance,
  InvocationCapabilities,
  InvocationInput,
  TurnId,
} from 'spaces-harness-broker-protocol'
import {
  BrokerErrorCode,
  CONSERVATIVE_LIFECYCLE_CAPABILITIES,
} from 'spaces-harness-broker-protocol'
import type { CaptureNormalizer, NormalizeOutcome } from '../../capture/capture-gate'
import { BrokerError } from '../../errors'
import {
  type AntigravityHookEnvelope,
  WORKSPACE_MISMATCH,
} from '../antigravity-cli-hrcpty/hook-bridge'
import { buildAntigravityHookEnv } from '../antigravity-shared/hook-env'
import {
  type AntigravityInteractionTurn,
  createAntigravityInteraction,
  matchesAntigravityHook,
} from '../antigravity-shared/interaction'
import { createAntigravityTranscript } from '../antigravity-shared/transcript'
import { createClaudeTranscriptWakeup } from '../claude-code-tmux/transcript-wakeup'
import type { ChildProcessInvocationSpec, Driver, DriverContext } from '../driver'
import { hasChildHarnessProcess, withDeliveryEvidence, withSteerRequiresOwnTurn } from '../driver'
import { ANTIGRAVITY_ACP_AUTHORITY } from '../evidence-authority'
import {
  type HookListenerHandle,
  buildHookSocketPath,
  listenForHookEnvelopes,
} from '../hook-callback/listener'
import { asRecord, getNumber, getString } from '../hook-json'
import { extractText } from '../tmux-shared'
import { observeAgyStderr, openAgySession } from './agy'
import { SESSION_UPDATES, TURN_UPDATES, createAcpTurnEvents } from './event-map'
import { AcpRpcClient } from './rpc-client'

const KIND = 'antigravity-acp'
const HOOKS = new Set(['PreInvocation', 'Stop'])
const CAPABILITIES: InvocationCapabilities = {
  admission: { classes: ['steer', 'queue', 'exclusive', 'preempt'] },
  bracketMintingMode: 'harness-evidence',
  queue: { cancelHarnessLocal: false },
  preempt: { mode: 'atomic' },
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
  turns: { concurrency: 'single', interrupt: 'protocol' },
  continuation: { supported: true, provider: 'google', keyKind: 'conversation' },
  events: { assistantDeltas: true, toolCalls: true, usage: true, diagnostics: true },
  control: { stop: true, dispose: true },
  finalResponse: { jsonSchema: false, perTurn: true, strict: true, parsedResult: false },
  lifecycle: CONSERVATIVE_LIFECYCLE_CAPABILITIES,
}

type Prompt = AntigravityInteractionTurn & {
  requestId: number
  text: string
  inputId: InvocationInput['inputId']
  accepted: ReturnType<typeof Promise.withResolvers<void>>
  finished: ReturnType<typeof Promise.withResolvers<AntigravityInteractionTurn['terminal']>>
  events: ReturnType<typeof createAcpTurnEvents>
  started: boolean
  cancelSent: boolean
  firstStep: number
}

function deliveryError(message: string): Error {
  return withDeliveryEvidence(new Error(message), 'not_written')
}

async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function createAntigravityAcpDriver(ipcDir = join(tmpdir(), 'harness-broker')): Driver {
  let runtime: ReturnType<typeof createRuntime> | undefined
  return {
    kind: KIND,
    version: '0.1.0',
    bracketMintingMode: 'harness-evidence',
    nativeSourceKind: 'provider-jsonrpc',
    evidenceAuthority: ANTIGRAVITY_ACP_AUTHORITY,
    preemptMode: 'atomic',
    steerLandingEvidence: 'transcript',
    resolvesSteerAtActuation: true,
    interruptLandingEvidence: 'ack',
    capabilities: () => CAPABILITIES,
    captureNormalizer: () => (record) =>
      runtime?.normalize(record) ?? { disposition: 'state-only' },
    async start(spec, ctx) {
      if (!hasChildHarnessProcess(spec) || spec.process.harnessTransport.kind !== 'jsonrpc-stdio') {
        throw new BrokerError(
          BrokerErrorCode.DispatchValidationFailed,
          'Antigravity ACP requires a stdio child process'
        )
      }
      const socket = buildHookSocketPath(ipcDir, 'agy-hooks', {
        invocationId: ctx.invocationId,
        runtimeId: spec.correlation?.['runtimeId'],
      })
      const env = buildAntigravityHookEnv(spec, ctx, socket)
      const session = createRuntime(ctx, socket, env, spec.launch?.sessionNote)
      runtime = session
      try {
        await session.start(spec)
        return { ok: true }
      } catch (error) {
        await session.stop()
        throw error
      }
    },
    async applyInputNow(input) {
      if (runtime === undefined) throw deliveryError('Antigravity ACP is not running')
      return runtime.prompt(extractText(input), input.inputId)
    },
    async applySteerNow(input) {
      if (runtime === undefined)
        throw withSteerRequiresOwnTurn(deliveryError('Antigravity ACP is not running'))
      return runtime.steer(extractText(input), input.inputId)
    },
    async interrupt(req) {
      if (req.scope === 'invocation') return { accepted: false, effect: 'unsupported' }
      return runtime?.interrupt() ?? { accepted: false, effect: 'no_active_turn' }
    },
    async stop() {
      await runtime?.stop()
      return { accepted: true, state: 'exited' }
    },
    async dispose() {
      await runtime?.stop()
    },
  }
}

function createRuntime(
  ctx: DriverContext,
  socket: string,
  env: Record<string, string>,
  sessionNote: string | undefined
) {
  let child: ChildProcessWithoutNullStreams | undefined
  let childClosed: Promise<void> | undefined
  let listener: HookListenerHandle | undefined
  let rpc: AcpRpcClient | undefined
  let sessionId: string | undefined
  let sessionProvenance: EventProvenance | undefined
  let current: Prompt | undefined
  let sequence = 0
  let stopping: Promise<void> | undefined
  let exited = false
  let transcriptPath: string | undefined
  const missedMail: string[] = []
  const transcript = createAntigravityTranscript(ctx, KIND)
  const wakeup = createClaudeTranscriptWakeup({
    onChange: () => {
      if (current?.started) drainTranscript(current)
    },
    onLost: (path, detail) =>
      ctx.emit('diagnostic', {
        level: 'warn',
        source: 'driver',
        message: `Antigravity transcript watch lost (${path}): ${detail}`,
      }),
  })
  const interaction = createAntigravityInteraction({
    ctx,
    env,
    transcript,
    active: () => (current?.started ? current : undefined),
    isClosed: () => stopping !== undefined || exited,
    isIdle: () => current === undefined,
    emitSteerMessage: true,
    sessionNote,
    onMissedMail: (text) => {
      missedMail.push(text)
      queueMicrotask(flushMissedMail)
    },
  })

  function flushMissedMail(): void {
    if (current !== undefined || stopping !== undefined || exited) return
    const text = missedMail.shift()
    if (text === undefined) return
    void prompt(text, undefined).catch((error: unknown) => {
      ctx.emit('diagnostic', {
        level: 'error',
        source: 'driver',
        message: `Could not submit Antigravity mail after a missed Stop reply: ${String(error)}`,
      })
      queueMicrotask(flushMissedMail)
    })
  }

  function drainTranscript(turn: Prompt): void {
    if (transcriptPath === undefined) return
    transcript.drain(transcriptPath, turn.firstStep, (row, provenance) => {
      interaction.observeRow(turn, row, {
        ...turn.events.extra(row.type, provenance),
        sourceTime: row.time,
      })
    })
  }

  function accept(turn: Prompt, rawType: string, provenance?: EventProvenance): void {
    if (turn.started) return
    turn.started = true
    const extra = turn.events.extra(rawType, provenance)
    ctx.emit(
      'turn.started',
      {
        turnId: turn.id,
        inputId: turn.inputId,
        source: 'broker-delivery',
        sessionId,
        prompt: turn.text,
      },
      extra
    )
    ctx.emit(
      'submission.executed',
      {
        submissionId: turn.inputId ?? `mail_submission_${turn.id}`,
        turnId: turn.id,
      },
      extra
    )
    turn.accepted.resolve()
  }

  function finish(
    turn: Prompt,
    terminal: NonNullable<Prompt['terminal']>,
    reason: string,
    rawType: string,
    provenance?: EventProvenance
  ): void {
    if (current !== turn) return
    if (turn.started) drainTranscript(turn)
    current = undefined
    turn.terminal = terminal
    const settleSteer = interaction.takeSteer()
    if (turn.started) {
      const { finalOutput, producedContent } = turn.events.finish()
      const extra = turn.events.extra(rawType, provenance)
      if (terminal === 'completed') {
        ctx.emit(
          'turn.completed',
          { turnId: turn.id, status: terminal, finalOutput, producedContent },
          extra
        )
        interaction.terminalMail(turn)
      } else if (terminal === 'interrupted') {
        ctx.emit(
          'turn.interrupted',
          { turnId: turn.id, status: terminal, finalOutput, reason },
          extra
        )
      } else {
        ctx.emit(
          'turn.failed',
          { turnId: turn.id, status: terminal, finalOutput, message: reason },
          extra
        )
      }
    } else {
      turn.accepted.reject(withDeliveryEvidence(new Error(reason), 'possibly_written'))
    }
    settleSteer()
    turn.finished.resolve(terminal)
    interaction.flushMissedMail()
    queueMicrotask(flushMissedMail)
  }

  function observeHook(
    envelope: AntigravityHookEnvelope,
    provenance?: EventProvenance
  ): Prompt | undefined {
    const turn = current
    const { event, payload, startedAt } = envelope
    if (envelope.workspaceMismatch !== undefined) {
      ctx.emit('continuation.cleared', { reason: WORKSPACE_MISMATCH }, { provenance })
      const message = 'Antigravity reported a working directory different from the seat directory'
      if (turn !== undefined) finish(turn, 'failed', message, event, provenance)
      ctx.emit(
        'invocation.failed',
        { reason: WORKSPACE_MISMATCH, message, data: envelope.workspaceMismatch },
        { provenance }
      )
      void stop()
      return
    }
    if (turn === undefined || getString(payload, 'conversationId') !== sessionId) return
    const path = getString(payload, 'transcriptPath')
    if (path !== undefined && path !== transcriptPath) {
      transcriptPath = path
      wakeup.select(path)
    } else if (path !== undefined && existsSync(path)) {
      wakeup.available(path)
    }
    if (
      event === 'PreInvocation' &&
      payload['invocationNum'] === 0 &&
      payload['lastUserInput'] === turn.text
    ) {
      turn.firstStep = Math.max(0, (getNumber(payload, 'initialNumSteps') ?? 1) - 1)
      accept(turn, event, provenance)
    }
    if (!turn.started || startedAt < turn.latestHook.startedAt) return
    turn.latestHook = { event, startedAt }
    drainTranscript(turn)
    return turn
  }

  function normalizeFrame(
    method: string,
    frame: Record<string, unknown>,
    provenance?: EventProvenance
  ): NormalizeOutcome {
    const turn = current
    if (method === 'session/new' || method === 'session/resume') {
      sessionProvenance = provenance
    } else if (method === 'session/update') {
      const params = asRecord(frame['params'])
      const update = asRecord(params['update'])
      const kind = getString(update, 'sessionUpdate') ?? ''
      if (params['sessionId'] !== sessionId) return { disposition: 'state-only' }
      const content = TURN_UPDATES.has(kind)
      if (!content && !SESSION_UPDATES.has(kind)) {
        return {
          disposition: 'blocked-unknown',
          family: 'conversation',
          message: `Unknown ACP session update ${kind}`,
        }
      }
      if (turn !== undefined && content) accept(turn, kind, provenance)
      if (turn?.started) {
        turn.events.observe(kind, update, provenance)
        return { disposition: 'normalized' }
      }
      if (content) {
        ctx.emit(
          'diagnostic',
          {
            level: 'debug',
            source: 'driver',
            message: `ACP activity outside a prompt: ${kind}`,
          },
          { provenance }
        )
        return { disposition: 'normalized' }
      }
    } else if (
      method === 'session/prompt' &&
      turn !== undefined &&
      frame['id'] === turn.requestId
    ) {
      const error = frame['error']
      if (error !== undefined) {
        finish(
          turn,
          'failed',
          getString(asRecord(error), 'message') ?? 'ACP prompt failed',
          method,
          provenance
        )
        return { disposition: 'normalized' }
      }
      const result = asRecord(frame['result'])
      accept(turn, method, provenance)
      const usage = result['usage']
      const reason = getString(result, 'stopReason') ?? 'missing stop reason'
      if (reason === 'end_turn' && usage === undefined) return { disposition: 'state-only' }
      if (usage !== undefined) {
        const tokens = asRecord(usage)
        ctx.emit(
          'usage.updated',
          {
            usage: {
              ...tokens,
              cacheReadInputTokens: tokens['cachedReadTokens'],
              cacheCreationInputTokens: tokens['cachedWriteTokens'],
              reasoningOutputTokens: tokens['thoughtTokens'],
            },
          },
          turn.events.extra(method, provenance)
        )
      }
      const terminal =
        reason === 'end_turn' ? 'completed' : reason === 'cancelled' ? 'interrupted' : 'failed'
      finish(turn, terminal, reason, method, provenance)
      return { disposition: 'normalized' }
    }
    return { disposition: 'state-only' }
  }

  const normalize: CaptureNormalizer = (captured) => {
    const frame = asRecord(JSON.parse(Buffer.from(captured.record.rawBytes).toString('utf8')))
    const provenance = captured.provenance()
    if (captured.record.sourceKind === 'hook') {
      observeHook(frame as AntigravityHookEnvelope, provenance)
      return { disposition: 'normalized' }
    }
    return normalizeFrame(captured.record.nativeType, frame, provenance)
  }

  function observeFrame(method: string, raw: string): void {
    if (ctx.capture === undefined) {
      normalizeFrame(method, asRecord(JSON.parse(raw)))
      return
    }
    ctx.capture.ingest(
      {
        provider: 'google',
        driverKind: KIND,
        sourceKind: 'provider-jsonrpc',
        sourceKey: 'agy-acp-stdout',
        nativeType: method,
        rawBytes: Buffer.from(raw),
      },
      normalize
    )
  }

  function hook(envelope: AntigravityHookEnvelope) {
    if (
      exited ||
      stopping !== undefined ||
      !matchesAntigravityHook(envelope, ctx, env, socket, HOOKS)
    )
      return
    let turn: Prompt | undefined
    if (ctx.capture === undefined) {
      turn = observeHook(envelope)
    } else {
      ctx.capture.ingest(
        {
          provider: 'google',
          driverKind: KIND,
          sourceKind: 'hook',
          sourceKey: socket,
          nativeType: envelope.event,
          rawBytes: Buffer.from(JSON.stringify(envelope)),
        },
        (record) => {
          turn = observeHook(
            asRecord(
              JSON.parse(Buffer.from(record.record.rawBytes).toString('utf8'))
            ) as AntigravityHookEnvelope,
            record.provenance()
          )
          return { disposition: 'normalized' }
        }
      )
    }
    if (envelope.event === 'Stop')
      return interaction.decideStop(envelope.payload, turn, envelope.startedAt)
    return turn === undefined ? {} : interaction.preInvocation(envelope.payload, turn)
  }

  async function prompt(text: string, inputId: InvocationInput['inputId']) {
    if (rpc === undefined || sessionId === undefined || stopping !== undefined || exited) {
      throw deliveryError('Antigravity ACP session is unavailable')
    }
    if (current !== undefined) throw deliveryError('Antigravity ACP already has a prompt open')
    let request: ReturnType<AcpRpcClient['request']>
    try {
      request = rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    } catch (error) {
      throw withDeliveryEvidence(error, 'not_written')
    }
    const id = `turn_${ctx.invocationId}_${++sequence}` as TurnId
    const turn: Prompt = {
      id,
      requestId: request.id,
      text,
      inputId,
      accepted: Promise.withResolvers<void>(),
      finished: Promise.withResolvers<Prompt['terminal']>(),
      events: createAcpTurnEvents(ctx, KIND, id, inputId),
      started: false,
      cancelSent: false,
      firstStep: transcript.nextStep,
      latestHook: { event: '', startedAt: Date.now() },
    }
    current = turn
    void request.response.catch((error: unknown) => {
      finish(turn, 'failed', String(error), 'session/prompt')
    })
    await turn.accepted.promise
    return { turnId: id }
  }

  function stop(): Promise<void> {
    stopping ??= (async () => {
      if (!exited && sessionId !== undefined && rpc !== undefined) {
        try {
          await within(
            rpc.request('session/close', { sessionId }).response,
            1000,
            'ACP session close timed out'
          )
        } catch (error) {
          ctx.emit('diagnostic', { level: 'debug', source: 'driver', message: String(error) })
        }
      }
      if (current !== undefined)
        finish(current, 'failed', 'Antigravity ACP stopped', 'session/close')
      interaction.close()
      wakeup.close()
      rpc?.close()
      if (child !== undefined && !exited && childClosed !== undefined) {
        child.kill('SIGTERM')
        const proc = child
        const kill = setTimeout(() => proc.kill('SIGKILL'), 1000)
        try {
          await childClosed
        } finally {
          clearTimeout(kill)
        }
      }
      await listener?.close()
    })()
    return stopping
  }

  return {
    normalize,
    prompt,
    stop,
    async start(spec: ChildProcessInvocationSpec) {
      listener = await listenForHookEnvelopes<AntigravityHookEnvelope>(socket, hook)
      const { command, args, cwd, limits } = spec.process
      ctx.emit('invocation.started', { command, args, cwd }, { driver: { kind: KIND } })
      child = spawn(command, args, { cwd, env, stdio: 'pipe' })
      childClosed = new Promise<void>((resolve) => {
        child?.once('close', (exitCode, signal) => {
          exited = true
          const reason = signal ? `signal ${signal}` : `exit code ${exitCode}`
          if (current !== undefined)
            finish(current, 'failed', `Antigravity ACP exited with ${reason}`, 'process-exit')
          rpc?.close(new Error(`Antigravity ACP exited with ${reason}`))
          if (stopping === undefined) {
            ctx.emit(
              'invocation.exited',
              { exitCode, signal, reason: 'process-exit' },
              { driver: { kind: KIND } }
            )
            void stop()
          }
          resolve()
        })
      })
      rpc = new AcpRpcClient(
        child,
        observeFrame,
        () => {
          ctx.emit('diagnostic', {
            level: 'warn',
            source: 'driver',
            message: 'ACP requested permission despite skipped permissions',
          })
        },
        (error) => {
          if (stopping !== undefined) return
          if (current !== undefined) finish(current, 'failed', error.message, 'transport-error')
          ctx.emit('invocation.failed', { message: error.message }, { driver: { kind: KIND } })
          void stop()
        }
      )
      createInterface({ input: child.stderr }).on('line', (line) => observeAgyStderr(ctx, line))
      sessionId = await within(
        openAgySession({
          rpc,
          ctx,
          cwd,
          driver: asRecord(spec.driver),
          continuation: spec.continuation?.key,
        }),
        limits?.startupTimeoutMs ?? 30_000,
        'Antigravity ACP startup timed out'
      )
      ctx.emit(
        'continuation.updated',
        { provider: 'google', kind: 'conversation', key: sessionId },
        { driver: { kind: KIND }, provenance: sessionProvenance }
      )
      ctx.emit('invocation.ready', { state: 'ready' }, { driver: { kind: KIND } })
    },
    async steer(text: string, inputId: InvocationInput['inputId']) {
      if (!current?.started)
        throw withSteerRequiresOwnTurn(deliveryError('Antigravity has no open turn to steer'))
      return interaction.holdSteer(text, inputId)
    },
    async interrupt() {
      const turn = current
      if (turn === undefined || rpc === undefined || sessionId === undefined) {
        return { accepted: false, effect: 'no_active_turn' } as const
      }
      if (!turn.cancelSent) {
        rpc.notify('session/cancel', { sessionId })
        turn.cancelSent = true
      }
      const terminal = await turn.finished.promise
      return terminal === 'interrupted'
        ? ({ accepted: true, effect: 'turn_interrupted' } as const)
        : ({ accepted: false, effect: 'no_active_turn' } as const)
    },
  }
}
