import type {
  BrokerCapabilities,
  ClientCapabilities,
  DriverSummary,
  InputPolicyWhenBusy,
  InvocationCapabilities,
} from './capabilities'
import type { InvocationCaptureReleaseRequest, InvocationCaptureReleaseResponse } from './capture'
import type { ContinuationUpdate } from './events'
import type { InputId, InvocationId, PermissionRequestId, TurnId } from './ids'
import type {
  BrokerAttachRequest,
  BrokerAttachResponse,
  BrokerProtocolVersion,
  HarnessInvocationSpec,
  InvocationAckEventsRequest,
  InvocationAckEventsResponse,
  InvocationEventsSinceRequest,
  InvocationEventsSinceResponse,
  InvocationInspectionSummary,
  InvocationPermissionRespondRequest,
  InvocationPermissionRespondResponse,
  InvocationSnapshot,
  InvocationSnapshotRequest,
} from './invocation'
import type { JsonRpcRequest } from './jsonrpc'
import type { AcceptedLifecyclePolicy, BrokerLifecyclePolicyOverlay } from './lifecycle'
import type { BrokerEnsureInvocationRequest, BrokerInstallIdentityRequest } from './participant'
import type {
  QueueCancelRequest,
  QueueJumpRequest,
  QueueListRequest,
  SeatProbeRequest,
  SubmissionEnqueueRequest,
  SubmissionInvokeRequest,
  SubmissionPreemptRequest,
  SubmissionSteerRequest,
  SubmissionWithdrawRequest,
  TurnManifestRequest,
} from './submission'

export type BrokerMethodV1 =
  | 'broker.hello'
  | 'broker.health'
  | 'invocation.start'
  | 'invocation.input'
  | 'invocation.interrupt'
  | 'invocation.stop'
  | 'invocation.status'
  | 'invocation.dispose'

export type BrokerMethodV2 =
  | BrokerMethodV1
  | 'broker.attach'
  | 'invocation.eventsSince'
  | 'invocation.ackEvents'
  | 'invocation.snapshot'
  | 'invocation.permission.respond'
  | 'broker.listInvocations'
  | 'invocation.capture.release'

export type BrokerMethodV3 =
  | BrokerMethodV2
  | 'submission.steer'
  | 'submission.enqueue'
  | 'submission.invoke'
  | 'submission.preempt'
  | 'submission.withdraw'
  | 'queue.list'
  | 'queue.jump'
  | 'queue.cancel'
  | 'turn.manifest'
  | 'seat.probe'

/**
 * Participant bootstrap + resident-invocation establishment (DESIGN rev6
 * §C.5/§C.5.1). Additive: no existing method changed shape, so the negotiated
 * protocol version is unchanged and an older controller keeps working.
 */
export type BrokerMethodV4 = BrokerMethodV3 | 'broker.installIdentity' | 'broker.ensureInvocation'

export type BrokerMethod = BrokerMethodV4

export type BrokerToClientRequestMethod = 'invocation.permission.request'
export type BrokerNotificationMethod = 'invocation.event'

export type BrokerCommand =
  | JsonRpcRequest<'broker.hello', BrokerHelloRequest>
  | JsonRpcRequest<'broker.health', BrokerHealthRequest>
  | JsonRpcRequest<'invocation.start', InvocationDispatchRequest>
  | JsonRpcRequest<'invocation.input', InvocationInputRequest>
  | JsonRpcRequest<'invocation.interrupt', InvocationInterruptRequest>
  | JsonRpcRequest<'invocation.stop', InvocationStopRequest>
  | JsonRpcRequest<'invocation.status', InvocationStatusRequest>
  | JsonRpcRequest<'invocation.dispose', InvocationDisposeRequest>
  | JsonRpcRequest<'broker.attach', BrokerAttachRequest>
  | JsonRpcRequest<'invocation.eventsSince', InvocationEventsSinceRequest>
  | JsonRpcRequest<'invocation.ackEvents', InvocationAckEventsRequest>
  | JsonRpcRequest<'invocation.snapshot', InvocationSnapshotRequest>
  | JsonRpcRequest<'invocation.permission.respond', InvocationPermissionRespondRequest>
  | JsonRpcRequest<'broker.listInvocations', BrokerListInvocationsRequest>
  | JsonRpcRequest<'invocation.capture.release', InvocationCaptureReleaseRequest>
  | JsonRpcRequest<'submission.steer', SubmissionSteerRequest>
  | JsonRpcRequest<'submission.enqueue', SubmissionEnqueueRequest>
  | JsonRpcRequest<'submission.invoke', SubmissionInvokeRequest>
  | JsonRpcRequest<'submission.preempt', SubmissionPreemptRequest>
  | JsonRpcRequest<'submission.withdraw', SubmissionWithdrawRequest>
  | JsonRpcRequest<'queue.list', QueueListRequest>
  | JsonRpcRequest<'queue.jump', QueueJumpRequest>
  | JsonRpcRequest<'queue.cancel', QueueCancelRequest>
  | JsonRpcRequest<'turn.manifest', TurnManifestRequest>
  | JsonRpcRequest<'seat.probe', SeatProbeRequest>
  | JsonRpcRequest<'broker.installIdentity', BrokerInstallIdentityRequest>
  | JsonRpcRequest<'broker.ensureInvocation', BrokerEnsureInvocationRequest>

export type {
  InvocationCurrentTurnSummary,
  InvocationInspectionSummary,
  InvocationLifecycleView,
  InvocationLivenessView,
  InvocationSnapshotResponse,
} from './invocation'

export interface BrokerHelloRequest {
  clientInfo: {
    name: string
    version?: string | undefined
  }
  protocolVersions: string[]
  capabilities?: ClientCapabilities | undefined
}

/**
 * Identity of the immutable ASP release an executable was built into
 * (T-08539). Compiled into the executable when the release is built, so it
 * names the code actually running rather than a launcher path or environment.
 */
export interface AspReleaseIdentity {
  releaseId: string
  sourceCommit: string
  builtAt: string
}

export interface BrokerHelloResponse {
  brokerInfo: {
    name: 'harness-broker'
    version: string
  }
  protocolVersion: BrokerProtocolVersion
  capabilities: BrokerCapabilities
  drivers: DriverSummary[]
  /**
   * The release this broker process is executing. Absent for a broker that
   * was not built into an immutable ASP release (checkout/workspace runs).
   */
  release?: AspReleaseIdentity | undefined
}

export interface BrokerHealthRequest {
  probeDrivers?: boolean | undefined
}

export interface BrokerHealthResponse {
  status: 'ok' | 'degraded' | 'shutting_down'
  activeInvocations: number
  drivers?: DriverSummary[] | undefined
}

/**
 * Dispatch-time runtime overlay (spec §3.3). Carries per-operation runtime
 * allocations and handles supplied AFTER profile selection by the HRC runtime
 * control plane (or the pre-HRC harness stand-in). This is NOT part of the
 * compiled/hashed spec: the compiled profile carries launch INTENT only
 * (`brokerTerminal.host: 'tmux'`), never a concrete tmux server socket.
 */
export interface InvocationRuntimeContext {
  /**
   * Legacy pre-allocated tmux server socket owned by the runtime control
   * plane. Kept as a boundary shim during migration to `terminalSurface`. New
   * dispatch paths SHOULD send `terminalSurface` instead; when BOTH are
   * present, `terminalSurface` wins. Driver code reads only `terminalSurface`
   * (Phase C/D flip); this field is accepted for backward compatibility only.
   */
  tmux?:
    | {
        socketPath: string
      }
    | undefined
  /**
   * Runtime-owned terminal surface (pane-lease) handed to the driver. For
   * `claude-code-tmux` / `codex-cli-tmux` dispatches, this carries the
   * runtime-allocated tmux pane the driver must attach to — the driver
   * NEVER owns the tmux server itself.
   *
   * `allowedOps` declares the capability scope this lease grants to the
   * driver; `inspect`, `sendInput`, and `sendInterrupt` are non-optional and
   * always true for tmux pane leases (Phase B capability gating consumes
   * this).
   *
   * tmux id shape rules (enforced by `validateDispatchRuntime`):
   *   - `sessionId` matches `^\$\d+$` (e.g. `$3`)
   *   - `windowId`  matches `^@\d+$` (e.g. `@7`)
   *   - `paneId`    matches `^%\d+$` (e.g. `%12`)
   */
  terminalSurface?:
    | {
        kind: 'tmux-pane'
        ownership: 'hrc'
        socketPath: string
        sessionId: string
        windowId: string
        paneId: string
        sessionName?: string | undefined
        windowName?: string | undefined
        allowedOps: {
          inspect: true
          sendInput: true
          sendInterrupt: true
          capture?: boolean | undefined
          resize?: boolean | undefined
        }
      }
    | {
        kind: 'hrcpty'
        ownership: 'hrc'
        socketPath: string
        allowedOps: {
          inspect: true
          sendInput: true
          sendInterrupt: true
          capture: true
          resize?: boolean | undefined
          spawn: true
        }
      }
    | undefined
  /**
   * Explicit route-policy bit for headless drivers that require an operator
   * presentation pane. This is dispatch-time runtime policy, not profile
   * identity and not part of the hashed driver spec.
   */
  terminalSurfaceRequired?: true | undefined
}

export interface InvocationStartRequest {
  spec: HarnessInvocationSpec
  initialInput?: InvocationInput | undefined
}

export interface InvocationDispatchRequest {
  startRequest: InvocationStartRequest
  dispatchEnv?: Record<string, string> | undefined
  /**
   * Dispatch-time runtime overlay. REQUIRED for tmux-driver dispatch
   * (`claude-code-tmux`, `codex-cli-tmux`): the driver attaches to this
   * runtime-owned tmux socket and must not own the tmux server. Absent for
   * routes that need no runtime resource handles.
   */
  runtime?: InvocationRuntimeContext | undefined
  /**
   * HRC-owned broker lifecycle dispatch overlay. This policy is outside the
   * compiled InvocationStartRequest and outside startRequestHash material. Raw
   * omission preserves legacy broker behavior; an explicit overlay is validated
   * at dispatch and audited with its own policyHash.
   */
  lifecyclePolicy?: BrokerLifecyclePolicyOverlay | undefined
}

/**
 * In `error.data` of a failed `invocation.start`, beside the error's own data.
 * It speaks about the message that start carried: `initialInput`, or without
 * one `spec.launch.initialPrompt`. Absent means no proof either way.
 */
export interface InvocationStartErrorData {
  /** `not_written`: the harness never got the message, so sending it again is safe. */
  deliveryEvidence?: 'not_written' | 'possibly_written' | undefined
}

export interface InvocationStartResponse {
  invocationId: InvocationId
  state: InvocationState
  capabilities: InvocationCapabilities
  acceptedLifecyclePolicy?: AcceptedLifecyclePolicy | undefined
}

export type InvocationState =
  | 'starting'
  | 'ready'
  | 'turn_active'
  | 'stopping'
  | 'exited'
  | 'failed'
  | 'disposed'

export interface InvocationInputRequest {
  invocationId: InvocationId
  input: InvocationInput
  policy?: InputPolicy | undefined
}

export interface InvocationInput {
  inputId?: InputId | undefined
  kind: 'user' | 'steer' | 'append_context'
  content: InputContent[]
  /**
   * Optional, typed, PER-TURN final response format (T-03779). Modeled as
   * broker input data — NOT a Codex driver-spec or invocation-global setting —
   * because Codex supports a schema per turn. Omitted or `{ kind: 'text' }`
   * means no structured-output request; `{ kind: 'json_schema', schema }` asks
   * the selected driver to constrain this turn's final assistant message to the
   * given JSON Schema (object root). Broker events stay string-based; callers
   * parse the returned JSON string themselves.
   */
  responseFormat?: InvocationResponseFormat | undefined
  metadata?: Record<string, string> | undefined
}

export type InvocationResponseFormat =
  | { kind: 'text' }
  | { kind: 'json_schema'; schema: Record<string, unknown> }

export type InputContent =
  | { type: 'text'; text: string }
  | { type: 'local_image'; path: string }
  | { type: 'file_ref'; path: string; mimeType?: string | undefined }

export interface InputPolicy {
  /**
   * `steer` (T-07155) applies the input to the ACTIVE turn through the driver's
   * `applySteerNow` instead of the FIFO drain queue, so a supervisor order can
   * preempt a busy worker. It is offered only to invocations whose composed
   * capabilities advertise it in `input.busyPolicies`; every other broker
   * rejects it rather than silently falling back to the tail queue.
   */
  whenBusy: InputPolicyWhenBusy
  timeoutMs?: number | undefined
}

export interface InvocationInputResponse {
  inputId: InputId
  accepted: boolean
  disposition: 'started' | 'queued' | 'attempted_steer' | 'rejected'
  reason?: string | undefined
  turnId?: TurnId | undefined
}

export interface InvocationInterruptRequest {
  invocationId: InvocationId
  scope: 'turn' | 'invocation'
  reason?: string | undefined
  graceMs?: number | undefined
}

export interface InvocationInterruptResponse {
  accepted: boolean
  effect: 'turn_interrupted' | 'invocation_stopping' | 'unsupported' | 'no_active_turn'
  reason?: string | undefined
}

export interface InvocationStopRequest {
  invocationId: InvocationId
  reason?: string | undefined
  graceMs?: number | undefined
}

export interface InvocationStopResponse {
  accepted: boolean
  state: InvocationState
}

export interface InvocationStatusRequest {
  invocationId: InvocationId
  probeLiveness?: boolean | undefined
}

export type InvocationStatusResponse = Pick<InvocationInspectionSummary, 'invocationId' | 'state'> &
  Partial<Omit<InvocationInspectionSummary, 'invocationId' | 'state'>> & {
    currentTurnId?: TurnId | undefined
    currentHarnessGeneration?: number | undefined
    currentTurnAttempt?: number | undefined
    continuation?: ContinuationUpdate | undefined
    capabilities: InvocationCapabilities
    process?:
      | {
          pid?: number | undefined
          exitCode?: number | null | undefined
          signal?: string | null | undefined
        }
      | undefined
  }

export interface InvocationDisposeRequest {
  invocationId: InvocationId
}

export interface InvocationDisposeResponse {
  disposed: true
}

export interface BrokerListInvocationsRequest {
  includeDisposed?: boolean | undefined
  probeLiveness?: boolean | undefined
}

export interface BrokerListInvocationsResponse {
  invocations: InvocationInspectionSummary[]
}

export interface PermissionRequestParams {
  invocationId: InvocationId
  turnId?: TurnId | undefined
  harnessGeneration?: number | undefined
  turnAttempt?: number | undefined
  permissionRequestId: PermissionRequestId
  kind: 'command' | 'file_change' | 'tool' | string
  subject: unknown
  defaultDecision: 'allow' | 'deny'
  deadlineMs?: number | undefined
}

export interface PermissionDecision {
  decision: 'allow' | 'deny'
  message?: string | undefined
  harnessGeneration?: number | undefined
  turnAttempt?: number | undefined
}

export type { InvocationCaptureReleaseRequest, InvocationCaptureReleaseResponse }

export type {
  BrokerAttachRequest,
  BrokerAttachResponse,
  InvocationAckEventsRequest,
  InvocationAckEventsResponse,
  InvocationEventsSinceRequest,
  InvocationEventsSinceResponse,
  InvocationPermissionRespondRequest,
  InvocationPermissionRespondResponse,
  InvocationSnapshot,
  InvocationSnapshotRequest,
}
