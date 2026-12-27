import type {
  HrcSocketPath,
  JoinArgs,
  JoinAttachRefused,
  JoinAttachRequest,
  JoinAttachResult,
  JoinRegisterRefused,
  JoinRegisterRequest,
  JoinRegisterResult,
  JoinResult,
} from './types'

/**
 * Per-request options. `timeoutMs` bounds the whole exchange (connect, HRC's
 * handling, body read): an HRC that accepts the connection and never answers
 * otherwise holds the caller forever (T-09977). The timeout rejects like any
 * other transport failure, so callers keep a single transport-error path.
 */
/** Keep equal to this package's `version` in package.json. */
export const HRC_JOIN_CLIENT_VERSION = '0.1.2'
const HRC_JOIN_CLIENT_USER_AGENT = `hrc-join-client/${HRC_JOIN_CLIENT_VERSION}`

export type JoinRequestOptions = {
  timeoutMs?: number | undefined
  /** The first-party component behind the request; see {@link resolvePraesidiumCaller}. */
  caller?: string | undefined
}

/**
 * service-api rev 4 §3: the caller sent as `X-Praesidium-Caller`. The explicit
 * component name, else `PRAESIDIUM_CALLER`, else `ASP_HANDLE` (the agent seat),
 * else `tty` when stdin is a terminal, else `unknown`. HRC validates the value.
 * Same order as hrc-sdk's resolvePraesidiumCaller.
 */
function resolvePraesidiumCaller(component?: string | undefined): string {
  const explicit = component?.trim()
  if (explicit) return explicit
  const fromEnv = process.env['PRAESIDIUM_CALLER']?.trim()
  if (fromEnv) return fromEnv
  const seat = process.env['ASP_HANDLE']?.trim()
  if (seat) return seat
  return process.stdin?.isTTY ? 'tty' : 'unknown'
}

async function postJoin(
  hrcSocketPath: HrcSocketPath,
  path: '/v1/participants/register' | '/v1/participants/attach',
  body: unknown,
  options: JoinRequestOptions = {}
): Promise<{ httpStatus: number; body: unknown }> {
  const response = await fetch(`http://localhost${path}`, {
    method: 'POST',
    unix: hrcSocketPath,
    // The L3 client name HRC logs and meters this request under (hrc-runtime T-11541).
    headers: {
      'content-type': 'application/json',
      'user-agent': HRC_JOIN_CLIENT_USER_AGENT,
      'x-praesidium-caller': resolvePraesidiumCaller(options.caller),
    },
    body: JSON.stringify(body),
    ...(options.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(options.timeoutMs) }),
  } as never)
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  return { httpStatus: response.status, body: parsed }
}

function toHrcError(
  body: unknown
): Pick<JoinRegisterRefused, 'reason' | 'detail' | 'refusalReason' | 'observed'> | undefined {
  if (!isRecord(body) || !isRecord(body['error'])) return undefined
  const code =
    typeof body['error']['code'] === 'string' ? (body['error']['code'] as string) : 'unknown'
  const message =
    typeof body['error']['message'] === 'string' ? (body['error']['message'] as string) : ''
  // The summon gate's refusal reason (`scope-retired`, `pin-mismatch`, ...)
  // rides in the error detail; `hrc_stale_context` alone cannot tell them apart.
  const errorDetail = isRecord(body['error']['detail']) ? body['error']['detail'] : {}
  const refusalReason = errorDetail['reason']
  const homeNodeId = errorDetail['homeNodeId']
  return {
    reason: `hrc_${code}`,
    detail: message,
    ...(typeof refusalReason === 'string' ? { refusalReason } : {}),
    ...(typeof homeNodeId === 'string' ? { observed: { homeNodeId } } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function registerParticipant(
  hrcSocketPath: HrcSocketPath,
  request: JoinRegisterRequest,
  options: JoinRequestOptions = {}
): Promise<JoinRegisterResult> {
  const { httpStatus, body } = await postJoin(
    hrcSocketPath,
    '/v1/participants/register',
    request,
    options
  )
  if (!isRecord(body) || typeof body['status'] !== 'string') {
    const envelope = toHrcError(body)
    if (envelope !== undefined) return { outcome: 'rejected', httpStatus, ...envelope }
    return {
      outcome: 'rejected',
      httpStatus,
      reason: 'hrc_join_malformed',
      detail: 'unparseable register response',
    }
  }
  if (body['status'] === 'registered') {
    const identity = body['identity']
    if (!isRecord(identity)) {
      return {
        outcome: 'rejected',
        httpStatus,
        reason: 'hrc_join_malformed',
        detail: 'registered response without identity',
      }
    }
    return {
      ...(Array.isArray(body['rejectedMetadata'])
        ? { rejectedMetadata: body['rejectedMetadata'] as { key: string; reason: string }[] }
        : {}),
      outcome: 'registered',
      httpStatus,
      scopeRef: String(body['scopeRef'] ?? request.requestedSessionRef),
      hostSessionId: String(body['hostSessionId'] ?? ''),
      generation: Number(body['generation'] ?? 1),
      created: body['created'] === true,
      resumed: body['resumed'] === true,
      observation: isRecord(body['observation'])
        ? {
            state:
              (body['observation']['state'] as 'prepared' | 'attachment_pending' | 'attached') ??
              'attachment_pending',
            detail: String(body['observation']['detail'] ?? ''),
          }
        : { state: 'attachment_pending', detail: '' },
      identity: {
        registrationId: String(identity['registrationId'] ?? ''),
        laneRef: String(identity['laneRef'] ?? 'main'),
        runtimeId: String(identity['runtimeId'] ?? ''),
        attemptId: String(identity['attemptId'] ?? ''),
        invocationId: String(identity['invocationId'] ?? ''),
        attachEpoch: Number(identity['attachEpoch'] ?? 1),
        requestId: String(identity['requestId'] ?? ''),
        operationId: String(identity['operationId'] ?? ''),
      },
      ...(isRecord(body['continuation'])
        ? {
            continuation: {
              carried: body['continuation']['carried'] === true,
              reason: String(body['continuation']['reason'] ?? ''),
              selected: body['continuation']['selected'],
              resumeState: String(body['continuation']['resumeState'] ?? ''),
            },
          }
        : {}),
    }
  }
  const refused: JoinRegisterRefused = {
    outcome: body['status'] === 'pending' ? 'pending' : 'rejected',
    httpStatus,
    reason: String(body['reason'] ?? 'hrc_join_unknown'),
    detail: String(body['detail'] ?? ''),
    ...(isRecord(body['observed'])
      ? {
          observed: {
            ...(typeof body['observed']['homeNodeId'] === 'string'
              ? { homeNodeId: body['observed']['homeNodeId'] as string }
              : {}),
          },
        }
      : {}),
  }
  return refused
}

export async function attachParticipant(
  hrcSocketPath: HrcSocketPath,
  request: JoinAttachRequest,
  options: JoinRequestOptions = {}
): Promise<JoinAttachResult> {
  const { httpStatus, body } = await postJoin(
    hrcSocketPath,
    '/v1/participants/attach',
    request,
    options
  )
  if (!isRecord(body) || typeof body['status'] !== 'string') {
    const envelope = toHrcError(body)
    if (envelope !== undefined) return { outcome: 'rejected', httpStatus, ...envelope }
    return {
      outcome: 'rejected',
      httpStatus,
      reason: 'hrc_join_malformed',
      detail: 'unparseable attach response',
    }
  }
  if (body['status'] === 'attached') {
    return {
      ...(Array.isArray(body['rejectedMetadata'])
        ? { rejectedMetadata: body['rejectedMetadata'] as { key: string; reason: string }[] }
        : {}),
      outcome: 'attached',
      httpStatus,
      registrationId: String(body['registrationId'] ?? request.registrationId),
      attemptId: String(body['attemptId'] ?? request.attemptId),
      attachEpoch: Number(body['attachEpoch'] ?? request.attachEpoch),
      prepared: body['prepared'] === true,
      observation: isRecord(body['observation'])
        ? { state: 'attached', detail: String(body['observation']['detail'] ?? '') }
        : { state: 'attached', detail: '' },
    }
  }
  const refused: JoinAttachRefused = {
    outcome: body['status'] === 'pending' ? 'pending' : 'rejected',
    httpStatus,
    reason: String(body['reason'] ?? 'hrc_join_unknown'),
    detail: String(body['detail'] ?? ''),
  }
  return refused
}

const FOREIGN_REASONS = new Set(['hrc_foreign_scope', 'participant_scope_bound_elsewhere'])

/** Another node owns the requested address; `observed.homeNodeId` names it. */
export function isScopeForeign(result: JoinRegisterResult): boolean {
  return result.outcome !== 'registered' && FOREIGN_REASONS.has(result.reason)
}

export function isScopeOccupied(result: JoinRegisterResult): boolean {
  return result.outcome !== 'registered' && result.reason === 'participant_scope_occupied'
}

export function isHostBindingConflict(result: JoinRegisterResult): boolean {
  return result.outcome !== 'registered' && result.reason === 'host_binding_conflict'
}

/** This node permanently retired the requested address; a fresh slot is needed. */
export function isScopeRetired(result: JoinRegisterResult): boolean {
  return (
    result.outcome !== 'registered' &&
    result.reason === 'hrc_stale_context' &&
    result.refusalReason === 'scope-retired'
  )
}

export function isIncarnationBoundElsewhere(result: JoinRegisterResult): boolean {
  return (
    result.outcome !== 'registered' &&
    result.reason === 'participant_host_incarnation_bound_elsewhere'
  )
}

export function isAttachEpochStale(result: JoinAttachResult): boolean {
  return result.outcome !== 'attached' && result.reason === 'participant_attach_epoch_stale'
}

export function isAttachConflict(result: JoinAttachResult): boolean {
  return result.outcome !== 'attached' && result.reason === 'participant_attach_conflict'
}

export async function joinAsParticipant(args: JoinArgs): Promise<JoinResult> {
  const options: JoinRequestOptions = args.caller === undefined ? {} : { caller: args.caller }
  const register = await registerParticipant(args.hrcSocketPath, args.register, options)
  if (register.outcome !== 'registered') {
    return { outcome: 'register-refused', register }
  }
  const prepared = await args.adapter.prepare({
    classId: args.prepare.classId,
    join: 'participant-served',
    participantKey: args.prepare.participantKey,
    workspaceCwd: args.prepare.workspaceCwd,
    preparation: args.prepare.preparation as never,
    identity: {
      requestId: register.identity.requestId as never,
      operationId: register.identity.operationId as never,
      hostSessionId: register.hostSessionId as never,
      generation: register.generation,
      runtimeId: register.identity.runtimeId as never,
      invocationId: register.identity.invocationId as never,
    },
    scopeRef: register.scopeRef,
    laneRef: register.identity.laneRef,
    attachEpoch: register.identity.attachEpoch,
  })
  if (prepared.status !== 'prepared') {
    return { outcome: 'not-prepared', register, reason: prepared.reason }
  }
  const attach = await attachParticipant(
    args.hrcSocketPath,
    {
      registrationId: register.identity.registrationId,
      attemptId: register.identity.attemptId,
      attachEpoch: register.identity.attachEpoch,
      ...(args.register.socketPath === undefined ? {} : { socketPath: args.register.socketPath }),
      descriptor: prepared.descriptor,
    },
    options
  )
  if (attach.outcome !== 'attached') {
    return { outcome: 'attach-refused', register, attach }
  }
  return { outcome: 'attached', register, attach }
}
