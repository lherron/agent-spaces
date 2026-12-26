import { connect } from 'node:net'

import { HARNESS_BROKER_VERSION } from '../version'

export const HRC_MAIL_STOP_SOCKET_ENV = 'HRC_MAIL_STOP_SOCKET'

const MAIL_STOP_DECISION_PATH = '/v1/internal/mail/stop-decision'
const MAIL_STOP_QUERY_TIMEOUT_MS = 1_000
const MAIL_HINT_DECISION_PATH = '/v1/internal/mail/hint-decision'
const MAIL_HINT_QUERY_TIMEOUT_MS = 250

export type MailStopDecision = {
  decision: 'block'
  reason: string
}

/**
 * T-08605: the hint is count-only — hrc-server's hint-decision returns
 * `{hint, heldCount, reason}` and names no drive attempt, so the parser
 * requires `hint` only. Requiring `driveAttemptId` dropped every real hint.
 */
export type MailHintDecision = {
  hint: string
}

/**
 * Ask HRC whether the current runtime may finish its active turn.
 *
 * This query deliberately happens in the provider hook process before the Stop
 * envelope reaches the broker. Otherwise normalizing Stop would close the run
 * before HRC could resolve the stable current-turn record. Every failure is an
 * allow: a missing env seam, malformed response, timeout, or unavailable daemon
 * must never wedge an interactive agent.
 */
export async function queryMailStopDecision(
  hookData: unknown,
  env: Record<string, string | undefined>,
  timeoutMs = MAIL_STOP_QUERY_TIMEOUT_MS
): Promise<MailStopDecision | undefined> {
  if (getHookEventName(hookData) !== 'Stop') {
    return undefined
  }
  const socketPath = env[HRC_MAIL_STOP_SOCKET_ENV]
  const runtimeId = env['HARNESS_BROKER_RUNTIME_ID']
  if (socketPath === undefined || socketPath.length === 0 || runtimeId === undefined) {
    return undefined
  }

  try {
    const response = await postUnixHttpJson(
      socketPath,
      MAIL_STOP_DECISION_PATH,
      { runtimeId },
      timeoutMs,
      resolveCaller(env)
    )
    if (response.status !== 200) {
      return undefined
    }
    const parsed = JSON.parse(response.body) as unknown
    if (!isRecord(parsed) || parsed['decision'] !== 'block') {
      return undefined
    }
    const reason = parsed['reason']
    return typeof reason === 'string' && reason.length > 0
      ? { decision: 'block', reason }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Ask HRC for count-only context about mail held behind this runtime's active
 * turn. PostToolUse is synchronous in Claude Code, so this path has a strict
 * 250 ms budget and every transport/protocol failure is silence.
 */
export async function queryMailHintDecision(
  hookData: unknown,
  env: Record<string, string | undefined>,
  event: 'PostToolUse' | 'PreInvocation' | 'UserPromptSubmit' = 'PostToolUse'
): Promise<MailHintDecision | undefined> {
  if (getHookEventName(hookData) !== event) {
    return undefined
  }
  const socketPath = env[HRC_MAIL_STOP_SOCKET_ENV]
  const runtimeId = env['HARNESS_BROKER_RUNTIME_ID']
  if (
    socketPath === undefined ||
    socketPath.length === 0 ||
    runtimeId === undefined ||
    runtimeId.length === 0
  ) {
    return undefined
  }

  try {
    const response = await postUnixHttpJson(
      socketPath,
      MAIL_HINT_DECISION_PATH,
      { runtimeId },
      MAIL_HINT_QUERY_TIMEOUT_MS,
      resolveCaller(env)
    )
    if (response.status !== 200) {
      return undefined
    }
    const parsed = JSON.parse(response.body) as unknown
    if (!isRecord(parsed)) return undefined
    const hint = parsed['hint']
    return typeof hint === 'string' && hint.length > 0 ? { hint } : undefined
  } catch {
    return undefined
  }
}

export function getHookEventName(value: unknown): string | undefined {
  let current = value
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current)) return undefined
    const direct = current['hook_event_name']
    if (typeof direct === 'string') return direct
    current = current['hookEvent'] ?? current['payload'] ?? current['hookData']
  }
  return undefined
}

/** service-api rev 4 §3 caller grammar; HRC rejects anything else. */
const CALLER_PATTERN = /^[A-Za-z0-9._:@/+-]{1,128}$/

/**
 * The seat this hook serves, sent as `X-Praesidium-Caller`: PRAESIDIUM_CALLER,
 * else ASP_HANDLE (agent@project:lane). The request is hand-written HTTP, so a
 * value outside the grammar is dropped rather than written into it.
 */
function resolveCaller(env: Record<string, string | undefined>): string | undefined {
  const caller = env['PRAESIDIUM_CALLER']?.trim() || env['ASP_HANDLE']?.trim()
  return caller !== undefined && CALLER_PATTERN.test(caller) ? caller : undefined
}

async function postUnixHttpJson(
  socketPath: string,
  path: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  caller: string | undefined
): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify(body)
  const request = [
    `POST ${path} HTTP/1.1`,
    'Host: localhost',
    'Content-Type: application/json',
    // The L3 client name HRC logs and meters this request under (hrc-runtime T-11541).
    `User-Agent: harness-broker/${HARNESS_BROKER_VERSION}`,
    ...(caller !== undefined ? [`X-Praesidium-Caller: ${caller}`] : []),
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    '',
    payload,
  ].join('\r\n')

  const raw = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const conn = connect(socketPath)
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      conn.destroy()
      reject(new Error('HRC mail stop query timed out'))
    }, timeoutMs)
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    conn.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    conn.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      // A complete length-framed response is available even while the peer's
      // Unix socket is still open after an asynchronous decision.
      const bytes = Buffer.concat(chunks)
      const separator = bytes.indexOf('\r\n\r\n')
      if (separator === -1) return
      const length = /^content-length:[ \t]*(\d+)\r?$/im.exec(
        bytes.subarray(0, separator).toString('ascii')
      )?.[1]
      if (length !== undefined && bytes.length >= separator + 4 + Number(length)) {
        finish()
        conn.destroy()
      }
    })
    conn.on('end', finish)
    conn.on('close', finish)
    conn.on('connect', () => {
      conn.write(request)
    })
  })

  const separator = raw.indexOf('\r\n\r\n')
  if (separator === -1) throw new Error('Malformed HRC mail stop response')
  const head = raw.slice(0, separator)
  const statusMatch = /^HTTP\/1\.[01] (\d{3})\b/.exec(head)
  if (statusMatch?.[1] === undefined) throw new Error('Missing HRC mail stop status')
  return { status: Number(statusMatch[1]), body: raw.slice(separator + 4) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
