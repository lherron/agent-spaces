import type { ClientCapabilities, InvocationCapabilities } from './capabilities'
import type { CaptureStateView } from './capture'
import type { InvocationInputResponse, InvocationState, PermissionRequestParams } from './commands'
import type {
  ContinuationUpdate,
  InvocationEventEnvelope,
  InvocationEventType,
  UsageModelIdentity,
} from './events'
import type { InputId, InvocationId, PermissionRequestId, TurnId } from './ids'
import type { IsoTimestamp } from './primitives'
import type { BrokerQueueEntry, SeatState, TurnManifestResponse } from './submission'

export type BrokerProtocolVersion = 'harness-broker/0.2' | 'harness-broker/0.3'

export const SUPPORTED_BROKER_PROTOCOL_VERSIONS = [
  'harness-broker/0.3',
  'harness-broker/0.2',
] as const satisfies readonly BrokerProtocolVersion[]

export type BrokerTerminalSurfaceReport =
  | { kind: 'hrcpty-socket'; socketPath: string }
  | {
      kind: 'tmux-session'
      socketPath: string
      sessionName: string
      windowId?: string | undefined
      windowName?: string | undefined
      paneId?: string | undefined
    }

export interface BrokerAttachRequest {
  runtimeId: string
  hostSessionId: string
  generation: number
  invocationId: InvocationId
  startRequestHash: string
  selectedProfileHash: string
  controllerInstanceId: string
  attachToken: string
  lastProjectedSeq?: number | undefined
  clientCapabilities?: ClientCapabilities | undefined
}

export interface BrokerAttachResponse {
  attached: true
  brokerInstanceId: string
  runtimeId: string
  generation: number
  invocationId: InvocationId
  activeControllerInstanceId: string
  currentSeq: number
  retentionFloorSeq: number
  snapshot: InvocationSnapshot
}

export interface InvocationSnapshotRequest {
  invocationId: InvocationId
  probeLiveness?: boolean | undefined
}

export interface InvocationCurrentTurnSummary {
  turnId: TurnId
  inputId?: InputId | undefined
  startedAt: IsoTimestamp
  attempt?: number | undefined
}

export interface InvocationLifecycleView {
  policyId?: string | undefined
  policyHash?: string | undefined
  retention: {
    mode: string
    idleTtlMs?: number | undefined
    idleSince?: IsoTimestamp | undefined
    computedRetireAt?: IsoTimestamp | undefined
    blockedBy?:
      | Array<'active-turn' | 'pending-input' | 'pending-permission' | 'not-ready'>
      | undefined
  }
  harnessRecovery: {
    mode: string
    currentGeneration?: number | undefined
  }
  turnRetry: {
    mode: string
    currentAttempt?: number | undefined
  }
  terminalReason?: string | undefined
}

export interface InvocationLivenessView {
  mode: 'cached' | 'probe'
  checkedAt: IsoTimestamp
  driver?:
    | {
        state: 'unknown' | 'healthy' | 'degraded' | 'unresponsive' | 'exited'
        reason?: string | undefined
        lastOutputAt?: IsoTimestamp | undefined
      }
    | undefined
  terminalSurface?:
    | {
        state: 'unknown' | 'alive' | 'missing' | 'unresponsive'
        checkedAt: IsoTimestamp
        reason?: string | undefined
      }
    | undefined
  process?:
    | {
        brokerPid?: number | undefined
        childPid?: number | undefined
        alive?: boolean | undefined
        exitCode?: number | null | undefined
        signal?: string | null | undefined
      }
    | undefined
}

/**
 * The latest context-bearing `usage.updated` sample of an invocation (T-10927).
 * Last write wins by seq; it persists for the invocation's life and is not
 * cleared at turn end. Metadata a sample omits is not borrowed from an earlier
 * one. A sample without `turnId` makes no claim about which turn it belongs to.
 */
export interface InvocationContextUsage {
  usedTokens: number
  windowTokens?: number | undefined
  model?: UsageModelIdentity | undefined
  turnId?: TurnId | undefined
  /** Envelope time of the sample. */
  observedAt: IsoTimestamp
  /** Envelope seq of the sample. */
  seq: number
}

export interface InvocationInspectionSummary {
  invocationId: InvocationId
  state: InvocationState
  driver: string
  startedAt: IsoTimestamp
  lastActivityAt: IsoTimestamp
  /** Count of turns that reached `turn.completed` over the invocation's life. */
  turnsCompleted?: number | undefined
  currentTurn?: InvocationCurrentTurnSummary | undefined
  currentSeq?: number | undefined
  lifecycle?: InvocationLifecycleView | undefined
  liveness?: InvocationLivenessView | undefined
  terminalSurface?: BrokerTerminalSurfaceReport | undefined
  /** Latest normalized context usage sample (T-10927). */
  context?: InvocationContextUsage | undefined
}

/**
 * A broker-owned pending permission request as surfaced in an
 * {@link InvocationSnapshot}. Extends the broker→client request params with the
 * ABSOLUTE deadline (`deadlineAt`) the broker will apply `defaultDecision` at —
 * so a reconnecting controller can render the remaining time without depending
 * on the relative `deadlineMs` from request time.
 */
export interface PendingPermissionRequest extends PermissionRequestParams {
  /** Absolute ISO-8601 instant after which the broker settles by defaultDecision. */
  deadlineAt: string
}

export type InvocationSnapshot = Pick<InvocationInspectionSummary, 'invocationId' | 'state'> &
  Partial<Omit<InvocationInspectionSummary, 'invocationId' | 'state' | 'currentSeq'>> & {
    invocationId: InvocationId
    state: InvocationState
    currentTurnId?: TurnId | undefined
    continuation?: ContinuationUpdate | undefined
    capabilities: InvocationCapabilities
    pendingInputIds: InputId[]
    inputDispositions: Record<string, InvocationInputResponse>
    pendingPermissionRequests: PendingPermissionRequest[]
    seat: SeatState
    brokerQueue: BrokerQueueEntry[]
    turnManifests: TurnManifestResponse[]
    terminalSurface?: BrokerTerminalSurfaceReport | undefined
    process?:
      | {
          brokerPid?: number | undefined
          childPid?: number | undefined
          exitCode?: number | null | undefined
          signal?: string | null | undefined
        }
      | undefined
    currentSeq: number
    retentionFloorSeq: number
    /**
     * Whether this invocation's normalization cursor is running or halted on a
     * blocked-unknown raw record (T-07853 §6.1). Absent on a broker with no
     * capture pipeline for the invocation. The seat keeps running when capture
     * is blocked; only capture halts, and it halts VISIBLY here.
     */
    capture?: CaptureStateView | undefined
  }

export type InvocationSnapshotResponse = InvocationSnapshot

export interface InvocationEventsSinceRequest {
  invocationId: InvocationId
  afterSeq: number
  live?: boolean | undefined
  types?: InvocationEventType[] | undefined
}

export interface InvocationEventsSinceResponse {
  events: InvocationEventEnvelope[]
  currentSeq: number
  retentionFloorSeq: number
  liveStreamAttached?: boolean | undefined
}

export interface InvocationAckEventsRequest {
  invocationId: InvocationId
  throughSeq: number
  controllerInstanceId: string
}

export interface InvocationAckEventsResponse {
  ackedThroughSeq: number
}

export interface InvocationPermissionRespondRequest {
  invocationId: InvocationId
  permissionRequestId: PermissionRequestId
  decision: 'allow' | 'deny'
  message?: string | undefined
  controllerInstanceId?: string | undefined
}

export type InvocationPermissionRespondResponse =
  | {
      status: 'accepted'
      permissionRequestId: PermissionRequestId
      decision: 'allow' | 'deny'
    }
  | {
      status: 'duplicate'
      permissionRequestId: PermissionRequestId
      originalDecision: 'allow' | 'deny'
    }
  | {
      status: 'conflict'
      permissionRequestId: PermissionRequestId
      originalDecision: 'allow' | 'deny'
      attemptedDecision: 'allow' | 'deny'
    }
  | {
      status: 'expired' | 'unknown'
      permissionRequestId: PermissionRequestId
    }

export interface HarnessInvocationSpec {
  specVersion: 'harness-broker.invocation/v1'
  invocationId?: InvocationId | undefined
  labels?: Record<string, string> | undefined
  harness: HarnessDescriptor
  process: HarnessProcessSpec
  interaction?: InteractionSpec | undefined
  continuation?: ContinuationSpec | undefined
  driver: CodexAppServerDriverSpec | MuseServeDriverSpec | UnknownDriverSpec
  sdk?: HarnessSdkSpec | undefined
  /** Semantic ASP identity consumed by the first-party agent-harness composition. */
  agent?: AgentHarnessSpec | undefined
  /**
   * Harness-kind-agnostic startup payload consumed by launch wrappers BEFORE the
   * harness TUI/protocol is ready: the material needed to frame-print the launch
   * header (system prompt + priming) into the terminal surface. Distinct from
   * `process` (pure exec shape) and from broker `InvocationInput` (subsequent
   * turns). Part of the deterministic launch contract — included in spec hashing.
   */
  launch?: HarnessLaunchSpec | undefined
  correlation?: Record<string, string> | undefined
}

export interface AgentHarnessSpec {
  agentId: string
  projectId?: string | undefined
  agentRoot?: string | undefined
  projectRoot?: string | undefined
  aspHome?: string | undefined
  runMode?: 'query' | 'heartbeat' | 'task' | 'maintenance' | undefined
  scopeRef?: string | undefined
  laneRef?: string | undefined
  runId?: string | undefined
  hostSessionId?: string | undefined
  generation?: number | undefined
  /**
   * Producer task context the compile prepared the prompt with (T-09860).
   * Typed task prompt facts only; the worker re-materializes with the same
   * facts on birth and replacement within this compiled invocation.
   */
  taskContext?:
    | {
        /** Structurally the HRC task context (spaces-runtime-contracts HrcTaskContext). */
        taskId: string
        phase: string | null
        role: string
        requiredEvidenceKinds: string[]
        hintsText: string
      }
    | undefined
}

export interface HarnessLaunchSpec {
  /** Path to the materialized system-prompt file (content read at launch for the header). */
  systemPromptFile?: string | undefined
  /** How the harness applies the system prompt; rides with systemPromptFile so the header labels it correctly. */
  systemPromptMode?: 'append' | 'replace' | undefined
  /**
   * Startup priming text. This is launch/header material, NOT broker
   * InvocationInput — the harness receives the priming via its launch argv, and
   * the launch wrapper uses this only to frame-print the priming section.
   */
  initialPrompt?: string | undefined
  /**
   * Text the driver adds to the resumed conversation, once per start and
   * without starting a turn (T-18565). A resumed Claude or Codex conversation
   * keeps its original standing instructions, so a changed prompt can't carry it.
   */
  sessionNote?: string | undefined
}

export interface HarnessDescriptor {
  frontend: string
  provider?: string | undefined
  driver: 'codex-app-server' | 'muse-serve' | string
  /** Applied tool policy of the compiled invocation. */
  toolPolicy?: 'none' | undefined
}

/** A process HRC/the broker launches as a child for this invocation. */
export interface ChildHarnessProcessSpec {
  command: string
  args: string[]
  cwd: string
  lockedEnv?: Record<string, string> | undefined
  /**
   * Ordered directory list prepended to the FINAL composed PATH, in array
   * order, using the platform delimiter. Applied AFTER the four-channel
   * disjoint-union env compose. PATH stays ambient/reserved and is forbidden in
   * lockedEnv/dispatchEnv; pathPrepend is the controlled reserved-key mutation.
   * Part of launch shape — included in all process-launch hash material.
   */
  pathPrepend?: string[] | undefined
  harnessTransport: ChildHarnessTransportSpec
  limits?: ProcessLimits | undefined
  execution?: never
}

/**
 * An already-external worker selected by the immutable execution release.
 *
 * This deliberately contains no executable launch fields: `command` and
 * `args` would falsely imply that the driver chooses or launches a child.
 * The release worker owns the selected driver and serves harness-broker
 * directly.
 */
export interface NativeWorkerProcessSpec {
  execution: 'native-worker'
  cwd: string
  lockedEnv?: Record<string, string> | undefined
  pathPrepend?: string[] | undefined
  limits?: ProcessLimits | undefined
  harnessTransport: { kind: 'native-worker' }
  command?: never
  args?: never
}

export type HarnessProcessSpec = ChildHarnessProcessSpec | NativeWorkerProcessSpec

export type ChildHarnessTransportSpec =
  | { kind: 'jsonrpc-stdio' }
  | { kind: 'pipes' }
  | { kind: 'pty'; cols?: number | undefined; rows?: number | undefined }
  | { kind: 'in-process' }

export type HarnessTransportSpec = ChildHarnessTransportSpec | { kind: 'native-worker' }

export interface HarnessSdkSpec {
  runtime: 'pi-sdk'
  provider: string
  modelId: string
  authMode: 'api-key' | 'oauth'
  thinkingLevel?: string | undefined
}

export interface InteractionSpec {
  mode: 'headless' | 'interactive' | 'service'
  turnConcurrency?: 'single' | undefined
  inputQueue?: 'none' | 'fifo' | undefined
}

export interface ContinuationSpec {
  provider: string
  key: string
  kind?: 'thread' | 'session' | 'conversation' | string | undefined
}

export interface ProcessLimits {
  startupTimeoutMs?: number | undefined
  turnTimeoutMs?: number | undefined
  stopGraceMs?: number | undefined
  maxEventBytes?: number | undefined
}

export interface CodexAppServerDriverSpec {
  kind: 'codex-app-server'
  presentation?: 'none' | 'tmux-tui' | 'codex-tui' | undefined
  transport?: 'jsonrpc-stdio' | 'websocket-unix' | undefined
  resumeThreadId?: string | undefined
  model?: string | undefined
  modelReasoningEffort?: string | undefined
  approvalPolicy?: 'untrusted' | 'on-failure' | 'on-request' | 'never' | undefined
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' | undefined
  defaultImageAttachments?: string[] | undefined
  permissionPolicy?: DriverPermissionPolicy | undefined
  resumeFallback?: 'start-fresh' | 'fail' | undefined
  /**
   * Task-scoped prompt content for THIS invocation (T-09860, EN-20252), sent as
   * `developerInstructions` on every `thread/start` and `thread/resume`. The
   * shared CODEX_HOME AGENTS.md stays task-invariant. Absent = today's null.
   */
  developerInstructions?: string | undefined
}

/**
 * Muse serve broker driver spec (T-08588, campaign P-00522).
 *
 * Mirrors CodexAppServerDriverSpec, adjusted for live MSP wire findings
 * (spikes 2-7, muse 1.3.0): serve takes no `--workspace` flag (workspace
 * travels as `session/start.workspaceRoot`), no approval flag (wire-side
 * `session/setApprovalMode`), and no TUI (no presentation/transport choice —
 * stdio only). `approvalMode` uses MSP's own closed enum
 * (allowAll|promptUnmatched|onRequest|denyUnmatched), not codex's
 * approvalPolicy values. Continuation is a ContinuationSpec with
 * provider 'muse', kind 'session'; resumeSessionId carries the session key.
 */
export interface MuseServeDriverSpec {
  kind: 'muse-serve'
  serveBin?: string | undefined
  workspace?: string | undefined
  /**
   * HOME posture for the serve child. 'isolated' (default) points $HOME plus
   * both XDG dirs at a fresh per-invocation dir. 'operator' keeps $HOME on
   * the operator home (required for model calls under keychain-bound oauth
   * credentials) while XDG_CONFIG_HOME/XDG_DATA_HOME stay disposable.
   */
  homeMode?: 'isolated' | 'operator' | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  approvalMode?: 'allowAll' | 'promptUnmatched' | 'onRequest' | 'denyUnmatched' | undefined
  permissionPolicy?: DriverPermissionPolicy | undefined
  resumeSessionId?: string | undefined
  resumeFallback?: 'start-fresh' | 'fail' | undefined
}

export interface DriverPermissionPolicy {
  mode: 'deny' | 'allow' | 'ask-client'
  timeoutMs?: number | undefined
  defaultDecision?: 'allow' | 'deny' | undefined
}

export type PermissionPolicy = DriverPermissionPolicy

export interface UnknownDriverSpec {
  kind: string
  [key: string]: unknown
}
