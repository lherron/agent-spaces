import type {
  AspReleaseIdentity,
  BrokerAttachRequest,
  BrokerAttachResponse,
  BrokerEnsureInvocationRequest,
  BrokerEnsureInvocationResponse,
  BrokerHealthRequest,
  BrokerHealthResponse,
  BrokerHelloRequest,
  BrokerHelloResponse,
  BrokerInstallIdentityRequest,
  BrokerInstallIdentityResponse,
  BrokerLifecyclePolicyOverlay,
  BrokerListInvocationsRequest,
  BrokerListInvocationsResponse,
  BrokerTransportKind,
  ClientCapabilities,
  InvocationAckEventsRequest,
  InvocationAckEventsResponse,
  InvocationCaptureReleaseRequest,
  InvocationCaptureReleaseResponse,
  InvocationDisposeRequest,
  InvocationDisposeResponse,
  InvocationEventEnvelope,
  InvocationEventsSinceRequest,
  InvocationEventsSinceResponse,
  InvocationId,
  InvocationInputRequest,
  InvocationInputResponse,
  InvocationInterruptRequest,
  InvocationInterruptResponse,
  InvocationPermissionRespondRequest,
  InvocationPermissionRespondResponse,
  InvocationRuntimeContext,
  InvocationSnapshot,
  InvocationSnapshotRequest,
  InvocationStartRequest,
  InvocationStartResponse,
  InvocationStatusRequest,
  InvocationStatusResponse,
  InvocationStopRequest,
  InvocationStopResponse,
  PermissionDecision,
  PermissionRequestParams,
  QueueCancelRequest,
  QueueCancelResponse,
  QueueJumpRequest,
  QueueJumpResponse,
  QueueListRequest,
  QueueListResponse,
  SeatProbeRequest,
  SeatProbeResponse,
  SubmissionClass,
  SubmissionEnqueueRequest,
  SubmissionInvokeRequest,
  SubmissionOrigin,
  SubmissionPreemptRequest,
  SubmissionResponse,
  SubmissionSteerRequest,
  SubmissionWithdrawRequest,
  SubmissionWithdrawResponse,
  TurnManifestRequest,
  TurnManifestResponse,
  TurnPolicy,
} from 'spaces-harness-broker-protocol'
import {
  BrokerErrorCode,
  SUPPORTED_BROKER_PROTOCOL_VERSIONS,
  validateCommand,
  validateInvocationDispatchRequest,
} from 'spaces-harness-broker-protocol'
import { type DeliveryEvidence, type Driver, withDeliveryEvidence } from './drivers/driver'
import { createDriverRegistry } from './drivers/registry'
import type { EnsureReceiptStore } from './ensure-receipt-store'
import { createEnsureReceiptStore } from './ensure-receipt-store'
import { BrokerError, toInvalidParamsBrokerError } from './errors'
import type { EventLedger } from './event-ledger'
import { replayBelowFloorError } from './event-ledger'
import { createInvocationEventSequencer } from './events'
import { createInvocationManager } from './invocation-manager'
import type { CommittedEventPublisher } from './ledger-commit'
import { createCommittedEventPublisher } from './ledger-commit'
import type {
  ParticipantEstablishment,
  ParticipantEstablishmentFaults,
} from './participant-establishment'
import {
  BOOTSTRAP_REFUSAL_MESSAGE,
  PreDriverEntryRefusal,
  createParticipantEstablishment,
} from './participant-establishment'
import type { DispatchEnv } from './runtime/env'
import { parseDispatchEnv } from './runtime/env'
import { HARNESS_BROKER_VERSION } from './version'

/**
 * Launch-time runtime identity a durable (unix) broker validates incoming
 * `broker.attach` requests against. Sourced from the broker's own CLI flags;
 * absent for stdio brokers (which never attach).
 */
export interface BrokerAttachIdentity {
  runtimeId: string
  hostSessionId: string
  generation: number
  attachToken: string
}

export interface BrokerOptions {
  drivers: Driver[]
  onEvent?: ((event: InvocationEventEnvelope) => void) | undefined
  now?: (() => Date) | undefined
  /**
   * Broker→client permission request transport (e.g. wired to
   * `ProtocolServer.request('invocation.permission.request', ...)`). When
   * present, ask-client permission policies can reach the connected client.
   */
  onPermissionRequest?:
    | ((params: PermissionRequestParams) => Promise<PermissionDecision>)
    | undefined
  maxInputQueueDepth?: number | undefined
  /** Delay between steer attempts a pane refused before paste. Defaults to 1 s. */
  steerRetryIntervalMs?: number | undefined
  /** How long a body waits for a covered input box before it is refused. Defaults to 10 min. */
  paneHoldLimitMs?: number | undefined
  /**
   * Directory the durable ledger lives in. The raw ingress journal and the
   * disposition index live beside it (§7.1, §8.1). Absent keeps capture
   * in-memory, exactly as a pathless `eventLedger` keeps events in-memory.
   */
  captureDir?: string | undefined
  /**
   * ONE line at WARN on this process's own stderr for each unclassified
   * `(driver, nativeType, family)` capture sees. Defaults to `process.stderr`;
   * injectable so a test can read the operator-facing line it writes.
   */
  logWarn?: ((line: string) => void) | undefined
  /**
   * Transports this broker process advertises in `broker.hello`. Defaults to
   * stdio only; the unix server entry point advertises both stdio and unix.
   */
  advertisedTransports?: BrokerTransportKind[] | undefined
  /**
   * Whether `broker.hello` advertises the attach/replay control surface. The
   * unix durable runtime advertises it; the stdio child does not.
   */
  advertiseAttachReplay?: boolean | undefined
  /**
   * Durable event ledger. When present, every emitted event is persisted
   * (append idempotent by `(invocationId, seq)`) before the client is notified,
   * and the eventsSince/ackEvents/snapshot control surface serves from it.
   */
  eventLedger?: EventLedger | undefined
  /**
   * Runtime identity that `broker.attach` validates incoming requests against.
   * Present only for the durable unix runtime.
   */
  attachIdentity?: BrokerAttachIdentity | undefined
  /**
   * Participant-served bootstrap posture (DESIGN rev6 §C.5). When true and no
   * launch `attachIdentity` was supplied, this broker serves ONLY
   * `broker.installIdentity` until an identity is installed.
   *
   * Opt-in on purpose: a unix broker started without identity flags is an
   * EXISTING supported non-participant route (the CLI's own long-lived-socket
   * tests, and the client package's transport suites all run one). Inferring
   * bootstrap posture from "no identity" would break that route to satisfy a
   * fixture; declaring the posture explicitly distinguishes the two.
   */
  participantBootstrap?: boolean | undefined
  /**
   * Directory the durable start-attempt receipt journal lives in (§C.5.1).
   * Defaults to `captureDir` — the durable broker's ledger directory — so the
   * receipts land beside the events they explain. Absent keeps receipts in
   * memory, exactly as a pathless ledger keeps events in memory.
   */
  receiptDir?: string | undefined
  /**
   * TEST-ONLY fault seams for the establishment path. Not reachable from any
   * CLI flag or environment variable; a test injects one by constructing the
   * broker in-process.
   */
  participantFaults?: ParticipantEstablishmentFaults | undefined
  /** Stable id reported in `broker.attach` responses. */
  brokerInstanceId?: string | undefined
  /**
   * The immutable ASP release this process was built into, reported in
   * `broker.hello` (T-08539). Supplied by the release entrypoint from identity
   * compiled into the executable; absent for checkout runs.
   */
  releaseIdentity?: AspReleaseIdentity | undefined
  authorizeSubmission?:
    | ((context: {
        invocationId: InvocationId
        class: SubmissionClass
        origin: SubmissionOrigin
        activeTurnId?: import('spaces-harness-broker-protocol').TurnId | undefined
        activeTurnPolicy?: TurnPolicy | undefined
      }) => boolean | Promise<boolean>)
    | undefined
  isOperator?: ((principalRef: string) => boolean) | undefined
  authorizeQueueJump?:
    | ((context: {
        invocationId: InvocationId
        principalRef: string
        submissionOrigin: SubmissionOrigin
        fromPosition: number
        toPosition: number
      }) => boolean | Promise<boolean>)
    | undefined
}

export interface Broker {
  hello(req: BrokerHelloRequest): Promise<BrokerHelloResponse>
  health(req: BrokerHealthRequest): Promise<BrokerHealthResponse>
  start(
    req: InvocationStartRequest,
    dispatchEnv?: Record<string, string> | undefined,
    runtime?: InvocationRuntimeContext | undefined,
    lifecyclePolicy?: BrokerLifecyclePolicyOverlay | undefined
  ): Promise<InvocationStartResponse>
  input(req: InvocationInputRequest): Promise<InvocationInputResponse>
  steer(req: SubmissionSteerRequest): Promise<SubmissionResponse>
  enqueue(req: SubmissionEnqueueRequest): Promise<SubmissionResponse>
  invoke(req: SubmissionInvokeRequest): Promise<SubmissionResponse>
  preempt(req: SubmissionPreemptRequest): Promise<SubmissionResponse>
  withdraw(req: SubmissionWithdrawRequest): Promise<SubmissionWithdrawResponse>
  queueList(req: QueueListRequest): Promise<QueueListResponse>
  queueJump(req: QueueJumpRequest): Promise<QueueJumpResponse>
  queueCancel(req: QueueCancelRequest): Promise<QueueCancelResponse>
  turnManifest(req: TurnManifestRequest): Promise<TurnManifestResponse>
  seatProbe(req: SeatProbeRequest): Promise<SeatProbeResponse>
  interrupt(req: InvocationInterruptRequest): Promise<InvocationInterruptResponse>
  stop(req: InvocationStopRequest): Promise<InvocationStopResponse>
  status(req: InvocationStatusRequest): Promise<InvocationStatusResponse>
  listInvocations(req: BrokerListInvocationsRequest): Promise<BrokerListInvocationsResponse>
  dispose(req: InvocationDisposeRequest): Promise<InvocationDisposeResponse>
  // --- Durability control surface (durable/unix runtime only) ---
  /**
   * Install this attempt's runtime identity (§C.5). The ONLY method a
   * participant-served broker answers before an identity exists. An exact
   * replay for the recorded epoch returns the same ack; a different epoch or
   * identity is refused.
   */
  installIdentity(req: BrokerInstallIdentityRequest): Promise<BrokerInstallIdentityResponse>
  /**
   * Establish the resident invocation this attempt will attach to (§C.5.1).
   * Wraps the ORDINARY start with a durable, retry-safe receipt keyed by
   * `startAttemptId`; never a second driver execution path.
   */
  ensureInvocation(req: BrokerEnsureInvocationRequest): Promise<BrokerEnsureInvocationResponse>
  attach(req: BrokerAttachRequest): Promise<BrokerAttachResponse>
  snapshot(req: InvocationSnapshotRequest): Promise<InvocationSnapshot>
  eventsSince(req: InvocationEventsSinceRequest): Promise<InvocationEventsSinceResponse>
  ackEvents(req: InvocationAckEventsRequest): Promise<InvocationAckEventsResponse>
  permissionRespond(
    req: InvocationPermissionRespondRequest
  ): Promise<InvocationPermissionRespondResponse>
  /**
   * Operator disposition for a blocked-unknown raw record. Mutating, so it
   * belongs on the fenced control connection and never on the read-only
   * observer surface (§8.2).
   */
  captureRelease(req: InvocationCaptureReleaseRequest): Promise<InvocationCaptureReleaseResponse>
}

export function createBroker(options: BrokerOptions): Broker {
  const { drivers, now = () => new Date() } = options
  const registry = createDriverRegistry(drivers)
  const eventLedger = options.eventLedger
  const sequencer = createInvocationEventSequencer({
    now,
    // Seq is a DURABLE position, not a per-process counter. Resuming it from the
    // ledger keeps the stream monotonic across a broker restart: an invocation
    // whose events survived a crash continues after its last committed record
    // instead of restarting at 1 and colliding with it.
    ...(eventLedger !== undefined
      ? { resumeSeq: (invocationId: InvocationId) => eventLedger.currentSeq(invocationId) }
      : {}),
  })
  // MUTABLE: `broker.installIdentity` publishes the attempt's identity onto the
  // same gate the launch flags fill for an HRC-hosted broker, so both join
  // directions reach one attach validation, not two.
  let attachIdentity = options.attachIdentity
  const brokerInstanceId = options.brokerInstanceId ?? `broker_${process.pid}`
  const baseOnEvent = options.onEvent ?? (() => {})
  // Commit before publish, fail closed. `commitAndPublish` durably appends
  // (write + fsync) and only then fans out; a failed append publishes NOTHING —
  // not that event, and not any later one on the same invocation — and drives
  // the invocation to a typed storage failure with its driver stopped.
  let publisher: CommittedEventPublisher | undefined
  const onEvent = eventLedger
    ? (event: InvocationEventEnvelope) => {
        if (publisher === undefined) {
          // Unreachable: assigned synchronously right after the manager is
          // built, before anything can emit. Loud rather than silent, because
          // silently dropping here would be a publication gap with no trace.
          throw new Error('Committed event publisher not initialised')
        }
        publisher.commitAndPublish(event)
      }
    : baseOnEvent
  const advertisedTransports: BrokerTransportKind[] = options.advertisedTransports ?? [
    'stdio-jsonrpc-ndjson',
  ]
  const advertiseAttachReplay = options.advertiseAttachReplay ?? false
  let clientCapabilities: ClientCapabilities = {}

  const manager = createInvocationManager({
    sequencer,
    onEvent,
    getClientCapabilities: () => clientCapabilities,
    onPermissionRequest: options.onPermissionRequest,
    maxInputQueueDepth: options.maxInputQueueDepth,
    ...(options.steerRetryIntervalMs !== undefined
      ? { steerRetryIntervalMs: options.steerRetryIntervalMs }
      : {}),
    ...(options.paneHoldLimitMs !== undefined ? { paneHoldLimitMs: options.paneHoldLimitMs } : {}),
    now,
    ...(options.captureDir !== undefined ? { captureDir: options.captureDir } : {}),
    ...(options.logWarn !== undefined ? { logWarn: options.logWarn } : {}),
    authorizeSubmission: options.authorizeSubmission,
    isOperator: options.isOperator,
    authorizeQueueJump: options.authorizeQueueJump,
  })

  if (eventLedger !== undefined) {
    publisher = createCommittedEventPublisher({
      ledger: eventLedger,
      publish: baseOnEvent,
      onStorageFailure: (failure) => manager.failForStorage(failure.invocationId, failure.detail),
    })
    commitTailRepairWarning(eventLedger, publisher, now)
  }

  /** Typed refusal for any actuating RPC on an invocation whose ledger failed. */
  function assertCommittable(invocationId: InvocationId): void {
    publisher?.assertCommittable(invocationId)
  }

  function requireManagedInvocation(invocationId: InvocationId) {
    const inv = manager.get(invocationId)
    if (!inv) {
      throw new BrokerError(
        BrokerErrorCode.UnknownInvocation,
        `Unknown invocation: ${invocationId}`,
        { invocationId }
      )
    }
    return inv
  }

  /**
   * Everything the ordinary start does BEFORE the invocation manager is
   * entered: dispatch-env parsing, dispatch validation, driver resolution.
   *
   * PURE — it reads the request and the driver registry and mutates nothing —
   * which is what lets `broker.ensureInvocation` ask it whether a refusal
   * precedes driver entry without duplicating the dispatch itself, and without
   * a second copy of these rules that could drift from this one.
   */
  function resolveOrdinaryStart(
    req: InvocationStartRequest,
    dispatchEnv?: Record<string, string> | undefined,
    runtime?: InvocationRuntimeContext | undefined,
    lifecyclePolicy?: BrokerLifecyclePolicyOverlay | undefined
  ): { driver: Driver; parsedDispatchEnv: DispatchEnv | undefined } {
    const parsedDispatchEnv = parseDispatchEnv(dispatchEnv, req.spec.process.lockedEnv)
    try {
      validateInvocationDispatchRequest({
        startRequest: req,
        ...(parsedDispatchEnv !== undefined ? { dispatchEnv: parsedDispatchEnv } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(lifecyclePolicy !== undefined ? { lifecyclePolicy } : {}),
      })
    } catch (err) {
      throw toInvalidParamsBrokerError(err) ?? err
    }

    const driverKind = req.spec.harness.driver
    const driver = registry.get(driverKind)
    if (!driver) {
      throw new BrokerError(
        BrokerErrorCode.DriverUnavailable,
        `No driver registered for kind: ${driverKind}`,
        { driverKind }
      )
    }
    const unavailableReason = driver.unavailableReason?.()
    if (unavailableReason !== undefined) {
      throw new BrokerError(BrokerErrorCode.DriverUnavailable, unavailableReason, { driverKind })
    }
    return { driver, parsedDispatchEnv }
  }

  /**
   * The ORDINARY start path, extracted so `broker.ensureInvocation` reaches
   * exactly the same validation, driver resolution and `manager.start` that
   * `invocation.start` does. Nothing about ensure is a parallel start.
   */
  function startOrdinaryInvocation(
    req: InvocationStartRequest,
    dispatchEnv?: Record<string, string> | undefined,
    runtime?: InvocationRuntimeContext | undefined,
    lifecyclePolicy?: BrokerLifecyclePolicyOverlay | undefined
  ): Promise<InvocationStartResponse> {
    let resolved: { driver: Driver; parsedDispatchEnv: DispatchEnv | undefined }
    try {
      resolved = resolveOrdinaryStart(req, dispatchEnv, runtime, lifecyclePolicy)
    } catch (err) {
      return Promise.reject(withDeliveryEvidence(err, 'not_written'))
    }

    // Non-async wrapper: the returned promise has a no-op catch pre-attached
    // so that bun's test runner doesn't flag it as an unhandled rejection when
    // the startup timeout fires before the caller awaits.
    let messageEvidence: DeliveryEvidence = 'not_written'
    const result = manager
      .start(
        req.spec,
        resolved.driver,
        req.initialInput,
        resolved.parsedDispatchEnv,
        runtime,
        lifecyclePolicy,
        () => {
          messageEvidence = 'possibly_written'
        }
      )
      .catch((err) => {
        // The driver's own evidence, when it gave any, wins.
        throw withDeliveryEvidence(err, messageEvidence)
      })
    result.catch(() => {})
    return result
  }

  const receiptStore: EnsureReceiptStore = createEnsureReceiptStore({
    ...((options.receiptDir ?? options.captureDir) !== undefined
      ? { dir: options.receiptDir ?? options.captureDir }
      : {}),
  })

  const establishment: ParticipantEstablishment = createParticipantEstablishment({
    brokerInstanceId,
    receiptStore,
    ...(options.attachIdentity !== undefined ? { launchIdentity: options.attachIdentity } : {}),
    onIdentityInstalled: (identity) => {
      attachIdentity = {
        runtimeId: identity.runtimeId,
        hostSessionId: identity.hostSessionId,
        generation: identity.generation,
        attachToken: identity.attachToken,
      }
    },
    hasResidentInvocation: (invocationId) => manager.get(invocationId) !== undefined,
    startInvocation: (request) => {
      // Ask the SAME pre-entry resolver the ordinary path asks, so a refusal
      // that provably precedes driver entry is reported as one. It is pure, so
      // asking it twice costs a validation pass and cannot drift from the
      // dispatch that follows — which a second private copy of these rules
      // would. Anything that rejects AFTER this point is an unknown outcome,
      // because `manager.start` rethrows a `driver.start` throw and a native
      // effect may already exist.
      try {
        resolveOrdinaryStart(
          request.startRequest,
          request.dispatchEnv,
          request.runtime,
          request.lifecyclePolicy
        )
      } catch (error) {
        return Promise.reject(new PreDriverEntryRefusal(error))
      }
      return startOrdinaryInvocation(
        request.startRequest,
        request.dispatchEnv,
        request.runtime,
        request.lifecyclePolicy
      )
    },
    now,
    ...(options.participantFaults !== undefined ? { faults: options.participantFaults } : {}),
  })

  async function buildSnapshot(
    invocationId: InvocationId,
    opts?: { probeLiveness?: boolean | undefined }
  ): Promise<InvocationSnapshot> {
    const inv = requireManagedInvocation(invocationId)
    // Snapshot delegates the shared inspection fields to the single read-model
    // helper, then APPENDS reconnect-only state (pending inputs/permissions,
    // input dispositions, retention floor). currentSeq comes from the durable
    // ledger when present (the reconnect cursor), falling back to the projected
    // seq for the stdio path.
    const summary = manager.buildInspectionSummary(invocationId, opts)
    const currentSeq = eventLedger?.currentSeq(invocationId) ?? summary.currentSeq ?? 0
    const retentionFloorSeq = eventLedger ? await eventLedger.retentionFloorSeq(invocationId) : 0
    const captureState = manager.captureState(invocationId)

    const inputDispositions: Record<string, InvocationInputResponse> = {}
    for (const [inputId, record] of inv.inputDispositions) {
      inputDispositions[inputId] = record.response
    }

    // Broker-owned pending permission requests, each carrying its ABSOLUTE
    // deadline so a reconnecting controller can render the remaining time (C2).
    const pendingPermissionRequests = Array.from(inv.pendingPermissions.values()).map((record) => ({
      ...record.params,
      deadlineAt: record.deadlineAt,
    }))

    return {
      ...summary,
      capabilities: inv.capabilities,
      pendingInputIds: inv.pending.map((item) => item.inputId),
      inputDispositions,
      pendingPermissionRequests,
      seat: manager.seatProbe(invocationId).seat,
      brokerQueue: manager.queueList(invocationId).entries,
      turnManifests: [...inv.turnManifests.values()],
      process: {
        brokerPid: process.pid,
        ...(inv.childPid !== undefined ? { childPid: inv.childPid } : {}),
        ...(inv.exitCode !== undefined ? { exitCode: inv.exitCode } : {}),
        ...(inv.signal !== undefined ? { signal: inv.signal } : {}),
      },
      currentSeq,
      retentionFloorSeq,
      // §5: capture must be VISIBLE. The cursor never stops (T-07883), so what
      // a controller reads here is `open` plus the per-key repeat counts for
      // every unclassified native type this invocation has seen.
      ...(captureState !== undefined ? { capture: captureState } : {}),
      ...(inv.currentTurnId !== undefined ? { currentTurnId: inv.currentTurnId } : {}),
      ...(inv.continuation !== undefined ? { continuation: inv.continuation } : {}),
    }
  }

  const facade: Broker = {
    async hello(req: BrokerHelloRequest): Promise<BrokerHelloResponse> {
      validateBrokerParams('broker.hello', req)

      const protocolVersion = SUPPORTED_BROKER_PROTOCOL_VERSIONS.find((version) =>
        req.protocolVersions.includes(version)
      )
      if (!protocolVersion) {
        throw new BrokerError(
          BrokerErrorCode.UnsupportedCapability,
          'No supported protocol version in request'
        )
      }

      // Store client capabilities for permission negotiation
      clientCapabilities = req.capabilities ?? {}

      const hasPermissionRequests = clientCapabilities.permissionRequests === true

      return {
        brokerInfo: {
          name: 'harness-broker',
          version: HARNESS_BROKER_VERSION,
        },
        protocolVersion,
        capabilities: {
          multiInvocation: false,
          transports: [...advertisedTransports],
          eventNotifications: true,
          brokerToClientRequests: hasPermissionRequests,
          ...(advertiseAttachReplay ? { attachReplay: true } : {}),
          // Inspection read-model (T-01851): advertise truthfully. This phase
          // implements listInvocations, timestamps, lifecycle view, cached
          // liveness, and the eventsSince type filter.
          inspection: {
            listInvocations: true,
            timestamps: true,
            lifecycleView: true,
            liveness: 'cached',
            eventTypeFilter: true,
          },
        },
        drivers: registry.summaries(),
        ...(options.releaseIdentity !== undefined
          ? { release: { ...options.releaseIdentity } }
          : {}),
      }
    },

    async health(req: BrokerHealthRequest): Promise<BrokerHealthResponse> {
      validateBrokerParams('broker.health', req)
      return {
        status: 'ok',
        activeInvocations: manager.activeCount(),
      }
    },

    start: startOrdinaryInvocation,

    input(req: InvocationInputRequest): Promise<InvocationInputResponse> {
      try {
        validateBrokerParams('invocation.input', req)
      } catch (err) {
        return Promise.reject(toInvalidParamsBrokerError(err) ?? err)
      }

      try {
        assertCommittable(req.invocationId)
      } catch (err) {
        return Promise.reject(err)
      }

      // Non-async: suppress unhandled rejection for turn timeout scenarios
      const result = manager.input(req)
      result.catch(() => {})
      return result
    },

    async steer(req: SubmissionSteerRequest): Promise<SubmissionResponse> {
      validateBrokerParams('submission.steer', req)
      return manager.steer(req)
    },

    async enqueue(req: SubmissionEnqueueRequest): Promise<SubmissionResponse> {
      validateBrokerParams('submission.enqueue', req)
      return manager.enqueue(req)
    },

    async invoke(req: SubmissionInvokeRequest): Promise<SubmissionResponse> {
      validateBrokerParams('submission.invoke', req)
      return manager.invoke(req)
    },

    async preempt(req: SubmissionPreemptRequest): Promise<SubmissionResponse> {
      validateBrokerParams('submission.preempt', req)
      return manager.preempt(req)
    },

    async withdraw(req: SubmissionWithdrawRequest): Promise<SubmissionWithdrawResponse> {
      validateBrokerParams('submission.withdraw', req)
      return manager.withdraw(req)
    },

    async queueList(req: QueueListRequest): Promise<QueueListResponse> {
      validateBrokerParams('queue.list', req)
      return manager.queueList(req.invocationId)
    },

    async queueJump(req: QueueJumpRequest): Promise<QueueJumpResponse> {
      validateBrokerParams('queue.jump', req)
      return manager.queueJump(req)
    },

    async queueCancel(req: QueueCancelRequest): Promise<QueueCancelResponse> {
      validateBrokerParams('queue.cancel', req)
      return manager.queueCancel(req)
    },

    async turnManifest(req: TurnManifestRequest): Promise<TurnManifestResponse> {
      validateBrokerParams('turn.manifest', req)
      return manager.turnManifest(req.invocationId, req.turnId)
    },

    async seatProbe(req: SeatProbeRequest): Promise<SeatProbeResponse> {
      validateBrokerParams('seat.probe', req)
      return manager.seatProbe(req.invocationId)
    },

    async interrupt(req: InvocationInterruptRequest): Promise<InvocationInterruptResponse> {
      validateBrokerParams('invocation.interrupt', req)
      assertCommittable(req.invocationId)
      return manager.interrupt(req)
    },

    async stop(req: InvocationStopRequest): Promise<InvocationStopResponse> {
      validateBrokerParams('invocation.stop', req)
      return manager.stop(req)
    },

    async status(req: InvocationStatusRequest): Promise<InvocationStatusResponse> {
      validateBrokerParams('invocation.status', req)
      return manager.status(
        req.invocationId,
        req.probeLiveness !== undefined ? { probeLiveness: req.probeLiveness } : undefined
      )
    },

    async listInvocations(
      req: BrokerListInvocationsRequest
    ): Promise<BrokerListInvocationsResponse> {
      validateBrokerParams('broker.listInvocations', req)
      return manager.listInvocations(req)
    },

    async dispose(req: InvocationDisposeRequest): Promise<InvocationDisposeResponse> {
      validateBrokerParams('invocation.dispose', req)
      return manager.dispose(req)
    },

    async installIdentity(
      req: BrokerInstallIdentityRequest
    ): Promise<BrokerInstallIdentityResponse> {
      validateBrokerParams('broker.installIdentity', req)
      return establishment.installIdentity(req)
    },

    async ensureInvocation(
      req: BrokerEnsureInvocationRequest
    ): Promise<BrokerEnsureInvocationResponse> {
      validateBrokerParams('broker.ensureInvocation', req)
      return establishment.ensureInvocation(req)
    },

    async attach(req: BrokerAttachRequest): Promise<BrokerAttachResponse> {
      validateBrokerParams('broker.attach', req)

      // Launch identity + attach token must match the runtime this broker was
      // started for. Any mismatch is AttachRejected (no information leak about
      // which field failed beyond the data bag).
      if (
        attachIdentity !== undefined &&
        (req.runtimeId !== attachIdentity.runtimeId ||
          req.hostSessionId !== attachIdentity.hostSessionId ||
          req.generation !== attachIdentity.generation ||
          req.attachToken !== attachIdentity.attachToken)
      ) {
        throw new BrokerError(
          BrokerErrorCode.AttachRejected,
          'Attach rejected: runtime identity or attach token mismatch',
          { runtimeId: req.runtimeId, generation: req.generation }
        )
      }

      // Below-floor attach fails typed (§8.3), and it is checked BEFORE the
      // resident-invocation gate on purpose. The ledger is durable; broker
      // memory is not. After a broker restart the invocation is gone from
      // memory, so an unknown-invocation rejection would mask exactly the case
      // §8.3 is about — HRC asking to resume from a sequence retention already
      // discarded. HRC must see `replay_below_floor` and mark the runtime
      // replay-stale, not an ambiguous AttachRejected. The identity/token gate
      // above still runs first, so this leaks nothing to an unauthenticated
      // peer.
      if (eventLedger !== undefined && req.lastProjectedSeq !== undefined) {
        const retentionFloorSeq = await eventLedger.retentionFloorSeq(req.invocationId)
        if (req.lastProjectedSeq < retentionFloorSeq) {
          throw replayBelowFloorError({
            invocationId: req.invocationId,
            afterSeq: req.lastProjectedSeq,
            retentionFloorSeq,
            currentSeq: eventLedger.currentSeq(req.invocationId),
          })
        }
      }

      const inv = manager.get(req.invocationId)
      if (!inv) {
        throw new BrokerError(
          BrokerErrorCode.AttachRejected,
          `Attach rejected: unknown invocation ${req.invocationId}`,
          { invocationId: req.invocationId }
        )
      }

      // Per-invocation request/profile hashes must match the started invocation.
      const correlation = inv.spec.correlation
      const correlatedStartHash = correlation?.['startRequestHash']
      const correlatedProfileHash = correlation?.['selectedProfileHash']
      if (
        (correlatedStartHash !== undefined && req.startRequestHash !== correlatedStartHash) ||
        (correlatedProfileHash !== undefined && req.selectedProfileHash !== correlatedProfileHash)
      ) {
        throw new BrokerError(
          BrokerErrorCode.AttachRejected,
          'Attach rejected: start-request or profile hash mismatch',
          { invocationId: req.invocationId }
        )
      }

      // Warm reattach is the broker's resume seam, so it is where a raw record
      // that was committed but never dispositioned gets re-driven (§7.3, §14
      // row 1): exactly one normalized result, because `replayPending` only
      // touches rows the durable index still calls `pending`. This runs BEFORE
      // the snapshot so the attaching controller sees the replayed facts in the
      // seq range it is told to resume from.
      manager.replayPendingCapture(req.invocationId)

      const snapshot = await buildSnapshot(req.invocationId)
      return {
        attached: true,
        brokerInstanceId,
        runtimeId: req.runtimeId,
        generation: req.generation,
        invocationId: req.invocationId,
        activeControllerInstanceId: req.controllerInstanceId,
        currentSeq: snapshot.currentSeq,
        retentionFloorSeq: snapshot.retentionFloorSeq,
        snapshot,
      }
    },

    async snapshot(req: InvocationSnapshotRequest): Promise<InvocationSnapshot> {
      validateBrokerParams('invocation.snapshot', req)
      return buildSnapshot(
        req.invocationId,
        req.probeLiveness !== undefined ? { probeLiveness: req.probeLiveness } : undefined
      )
    },

    async eventsSince(req: InvocationEventsSinceRequest): Promise<InvocationEventsSinceResponse> {
      validateBrokerParams('invocation.eventsSince', req)
      if (!eventLedger) {
        throw new BrokerError(
          BrokerErrorCode.EventReplayUnavailable,
          'Event replay unavailable: no durable ledger configured',
          { invocationId: req.invocationId }
        )
      }
      // eventsSince rejects below the retention floor (EventReplayUnavailable).
      const replayed = await eventLedger.eventsSince(req.invocationId, req.afterSeq)
      // request.types filters ONLY the returned events. currentSeq and the
      // retention floor still describe the FULL ledger so a reconnecting client
      // advances safely past event types it did not ask to render.
      const events =
        req.types !== undefined
          ? replayed.filter((event) => req.types?.includes(event.type))
          : replayed
      const currentSeq = eventLedger.currentSeq(req.invocationId)
      const retentionFloorSeq = await eventLedger.retentionFloorSeq(req.invocationId)
      return { events, currentSeq, retentionFloorSeq }
    },

    async ackEvents(req: InvocationAckEventsRequest): Promise<InvocationAckEventsResponse> {
      validateBrokerParams('invocation.ackEvents', req)
      if (!eventLedger) {
        throw new BrokerError(
          BrokerErrorCode.EventReplayUnavailable,
          'Event ack unavailable: no durable ledger configured',
          { invocationId: req.invocationId }
        )
      }
      // Monotonic per invocation; controller-fencing is enforced by the caller.
      return eventLedger.ackEvents(req.invocationId, req.throughSeq)
    },

    async permissionRespond(
      req: InvocationPermissionRespondRequest
    ): Promise<InvocationPermissionRespondResponse> {
      validateBrokerParams('invocation.permission.respond', req)
      assertCommittable(req.invocationId)
      return manager.permissionRespond(req)
    },

    async captureRelease(
      req: InvocationCaptureReleaseRequest
    ): Promise<InvocationCaptureReleaseResponse> {
      validateBrokerParams('invocation.capture.release', req)
      // A release COMMITS events (`capture.released`, and the operator-authored
      // normalized event). If this invocation's ledger is poisoned there is
      // nowhere to commit them, so refuse rather than resume a cursor whose
      // output cannot be published.
      assertCommittable(req.invocationId)
      return manager.captureRelease(req)
    },
  }

  if (options.participantBootstrap !== true) {
    return facade
  }
  return guardParticipantBootstrap(facade, () => establishment.installedIdentity() === undefined)
}

/**
 * Bootstrap posture (§C.5): a participant-served broker serves ONLY
 * `broker.installIdentity` until an identity exists.
 *
 * The refusal covers the WHOLE surface, not just attach, because with
 * `attachIdentity` undefined `broker.attach` validates nothing — so anything
 * this broker answers before an identity is installed is answered to a caller
 * it cannot authenticate. Applied here rather than at the transport so both the
 * general method registration and the unix durability registration are gated by
 * one decision.
 */
function guardParticipantBootstrap(broker: Broker, bootstrapPending: () => boolean): Broker {
  const guarded: Record<string, unknown> = {}
  for (const [name, member] of Object.entries(broker)) {
    if (name === 'installIdentity' || typeof member !== 'function') {
      guarded[name] = member
      continue
    }
    const method = member as (...args: unknown[]) => unknown
    guarded[name] = (...args: unknown[]): unknown => {
      if (bootstrapPending()) {
        return Promise.reject(
          new BrokerError(BrokerErrorCode.BrokerBootstrapRequired, BOOTSTRAP_REFUSAL_MESSAGE, {
            method: name,
          })
        )
      }
      return method(...args)
    }
  }
  return guarded as unknown as Broker
}

/**
 * Record a startup trailing-segment repair on the stream itself. The truncation
 * already happened when the ledger opened; this commits the fact so a
 * reconnecting controller sees WHY its sequence jumped instead of inferring it.
 * Attributed to the last intact record's invocation — with no intact record
 * there is no invocation to attribute it to, so it is reported on stderr only.
 */
function commitTailRepairWarning(
  eventLedger: EventLedger,
  publisher: CommittedEventPublisher,
  now: () => Date
): void {
  const repair = eventLedger.tailRepair()
  if (repair === undefined) {
    return
  }
  const message = `Event ledger tail repaired: discarded ${repair.truncatedBytes} torn trailing byte(s) at offset ${repair.truncatedAtOffset}`
  if (repair.lastIntact === undefined) {
    process.stderr.write(`${message} (no intact record to attribute the warning to)\n`)
    return
  }
  const invocationId = repair.lastIntact.invocationId
  const event: InvocationEventEnvelope = {
    invocationId,
    seq: eventLedger.currentSeq(invocationId) + 1,
    time: now().toISOString(),
    type: 'capture.warning',
    payload: {
      kind: 'ledger_tail_repaired',
      message,
      raw: {
        truncatedAtOffset: repair.truncatedAtOffset,
        truncatedBytes: repair.truncatedBytes,
        lastIntactSeq: repair.lastIntact.seq,
      },
    },
  } as InvocationEventEnvelope
  publisher.commitAndPublish(event)
}

function validateBrokerParams(method: string, params: unknown): void {
  try {
    validateCommand({ jsonrpc: '2.0', id: 'broker_facade_validation', method, params })
  } catch (err) {
    throw toInvalidParamsBrokerError(err) ?? err
  }
}
