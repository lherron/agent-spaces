/**
 * Everything aspd records about a request: its lifecycle lines
 * (`request.admitted`, `request.slow`, `request.answered`), the L3
 * `rpc.request` line, and usage metrics (T-11824): one `request` row per
 * (op, client, outcome) and one `connection` row per connection close.
 *
 * Observation never changes a reply: handlers' results and errors pass through.
 */
import { type CompilePromptSize, recordCompilePhases } from 'agent-spaces'
import type { AspcMethodHandler, AspcMethodRequest } from 'spaces-aspc'
import { type UsageMetrics, usageMetricsLabel } from 'spaces-config/usage-metrics'
import { BrokerError } from 'spaces-harness-broker'
import type { ProtocolRequestCompletion } from 'spaces-harness-broker/protocol-server'
import { asRecord } from './json-record.js'
import { formatAspdLogLine } from './log.js'

/**
 * Launch-path methods also log `request.admitted`, so an in-flight launch is
 * visible before it answers. The hello/observation churn (≈99.9% of requests)
 * logs only its answered line.
 */
const ADMISSION_LOGGED_METHODS = new Set([
  'aspc.compileHarnessInvocation',
  'aspc.prepareProcessInvocation',
])

/** Methods whose answered line carries compiler phase timings. */
const PHASED_METHODS = new Set(['aspc.compileHarnessInvocation'])

const MAX_LOGGED_ERROR_CHARS = 2000

function clipError(message: string): string {
  return message.length > MAX_LOGGED_ERROR_CHARS
    ? `${message.slice(0, MAX_LOGGED_ERROR_CHARS)}…`
    : message
}

const round1 = (ms: number): number => Math.round(ms * 10) / 10

/**
 * A field of an ok:false result body, read from diagnostics[0], then
 * resolution, then failure, then the body itself (raspd's `completion` reads
 * the same chain, so labels match across daemons). Undefined for ok results.
 */
function rejectionField(result: unknown, key: 'code' | 'message'): { value: unknown } | undefined {
  const record = asRecord(result)
  if (record?.['ok'] !== false) return undefined
  const diagnostics = record['diagnostics']
  const first = Array.isArray(diagnostics) ? asRecord(diagnostics[0]) : undefined
  const resolution = asRecord(record['resolution'])
  const failure = asRecord(record['failure'])
  return { value: first?.[key] ?? resolution?.[key] ?? failure?.[key] ?? record[key] }
}

/** ok | rejected:<code> for a result body. */
function resultOutcome(result: unknown): string {
  const rejected = rejectionField(result, 'code')
  if (rejected === undefined) return 'ok'
  return `rejected:${typeof rejected.value === 'string' ? rejected.value : 'unknown'}`
}

/** The first diagnostic message of an ok:false result body, for the request log. */
function resultError(result: unknown): string | undefined {
  const message = rejectionField(result, 'message')?.value
  return typeof message === 'string' ? clipError(message) : undefined
}

function errorOutcome(error: unknown): string {
  if (error instanceof BrokerError) return `error:${String(error.code)}`
  const code = asRecord(error)?.['code']
  return `error:${typeof code === 'string' || typeof code === 'number' ? String(code) : 'exception'}`
}

/** Reply sizes already measured by the request observer, so metrics never re-serialize a compile result. */
const measuredReplyBytes = new WeakMap<object, number>()

function replyBytes(result: unknown): number | undefined {
  try {
    const json = JSON.stringify(result)
    return json === undefined ? undefined : Buffer.byteLength(json)
  } catch {
    return undefined
  }
}

function callerLabel(caller: unknown): string {
  if (caller === undefined) return 'unknown'
  return typeof caller === 'string' &&
    caller.length >= 1 &&
    caller.length <= 128 &&
    !/[^A-Za-z0-9._:@/+-]/.test(caller)
    ? caller
    : 'invalid'
}

/**
 * Caller correlation read from request params, never required. HRC's
 * `broker.timing precompile-compile-rpc` line logs the same runtimeId it
 * allocates into `compileRequest.identity`.
 */
function requestCorrelation(params: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const record = asRecord(params)
  const compileRequest = asRecord(record?.['compileRequest'])
  const identity = asRecord(compileRequest?.['identity'])
  for (const key of ['runtimeId', 'traceId', 'invocationId'] as const) {
    const value = identity?.[key]
    if (typeof value === 'string') out[key] = value
  }
  const scopeRef = compileRequest?.['scopeRef']
  if (typeof scopeRef === 'string') out['scopeRef'] = scopeRef
  const agentId = asRecord(record?.['context'])?.['agentId']
  if (typeof agentId === 'string') out['agentId'] = agentId
  return out
}

export interface ConnectionObserver {
  /** The protocol server's completion hook: the `rpc.request` line and request metrics. */
  onRequestComplete(completion: ProtocolRequestCompletion): void
  /** Count the `connection` row: how many requests this connection carried. */
  closed(): void
}

export function observeConnection(
  log: (line: string) => void,
  metrics: UsageMetrics | undefined
): ConnectionObserver {
  // Keyed by the first client name the connection sent (the hello-per-call pattern).
  const usage = { requests: 0, client: 'unknown' }
  return {
    onRequestComplete(completion) {
      const resultStatus = resultOutcome(completion.result)
      const outcome =
        completion.error !== undefined
          ? String(completion.error.code)
          : resultStatus.startsWith('rejected:')
            ? resultStatus.slice('rejected:'.length)
            : 'ok'
      const message = completion.error?.message ?? resultError(completion.result)
      log(
        formatAspdLogLine(
          outcome === 'ok' ? 'info' : completion.error?.code === -32603 ? 'error' : 'warn',
          'rpc',
          'rpc.request',
          {
            listener: 'aspd',
            op: completion.method,
            client: completion.client,
            caller: callerLabel(completion.caller),
            durationMs: round1(completion.durationMs),
            outcome,
            ...(message === undefined ? {} : { code: outcome, message: clipError(message) }),
          }
        )
      )
      if (metrics === undefined) return
      const client = usageMetricsLabel(completion.client)
      usage.requests += 1
      if (usage.client === 'unknown') usage.client = client
      const bytes =
        completion.error !== undefined
          ? replyBytes(completion.error)
          : ((typeof completion.result === 'object' && completion.result !== null
              ? measuredReplyBytes.get(completion.result)
              : undefined) ?? replyBytes(completion.result))
      metrics.count(
        'request',
        { op: completion.method, client, outcome },
        { ms: completion.durationMs, ...(bytes === undefined ? {} : { replyBytes: bytes }) }
      )
    },
    closed() {
      metrics?.count('connection', { client: usage.client }, { requests: usage.requests })
    },
  }
}

export interface ObservedRequest {
  log: (line: string) => void
  slowRequestMs: number
  releaseId: string
  connectionId: number
  method: string
  request: AspcMethodRequest
  handler: AspcMethodHandler
  /**
   * Runs once the reply frame has been written: the protocol server writes it
   * in a microtask after the handler settles, and this runs on the next
   * macrotask, just before the `request.answered` line.
   */
  onAnswered: () => void
}

function promptSizeData(
  result: unknown,
  request: AspcMethodRequest,
  releaseId: string,
  measurement: CompilePromptSize | undefined
): Record<string, unknown> | undefined {
  const body = asRecord(result)
  if (body?.['ok'] !== true || measurement === undefined) return undefined
  const plan = asRecord(body['plan'])
  if (plan === undefined) return undefined
  const requestBody = asRecord(asRecord(request.params)?.['compileRequest'])
  const token = (value: unknown, fallback: string | null) =>
    typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(value) ? value : fallback
  const runMode = asRecord(plan['placement'])?.['runMode']
  return {
    schemaVersion: 'asp-compiled-prompt-size/v1',
    agentId: token(
      measurement.identity?.agentId,
      token(asRecord(plan['agent'])?.['id'], 'unknown')
    ),
    projectId: token(measurement.identity?.projectId, null),
    harness: asRecord(plan['selection'])?.['harness'],
    driver: asRecord(plan['execution'])?.['driver'],
    compileId: plan['compileId'],
    releaseId,
    producer: 'bun',
    continuation: requestBody?.['continuation'] === undefined ? 'fresh' : 'resume',
    ...(['query', 'heartbeat', 'task', 'maintenance'].includes(String(runMode)) ? { runMode } : {}),
    totalBytes: measurement.sections.reduce((total, section) => total + section.bytes, 0),
    callerInputBytes: measurement.callerInputBytes,
    sections: measurement.sections,
  }
}

/** Run one admitted request, logging its admission, slowness and answer. */
export async function observeRequest(options: ObservedRequest): Promise<unknown> {
  const { log, slowRequestMs, method, request, handler } = options
  const startedAt = new Date()
  const startedMs = performance.now()
  const base = {
    conn: options.connectionId,
    id: String(request.id),
    method,
    ...requestCorrelation(request.params),
  }
  if (ADMISSION_LOGGED_METHODS.has(method)) {
    log(
      formatAspdLogLine('info', 'rpc', 'request.admitted', {
        ...base,
        startedAt: startedAt.toISOString(),
      })
    )
  }
  const slowTimer = setTimeout(() => {
    log(
      formatAspdLogLine('warn', 'rpc', 'request.slow', {
        ...base,
        startedAt: startedAt.toISOString(),
        elapsedMs: round1(performance.now() - startedMs),
        slowRequestMs,
      })
    )
  }, slowRequestMs)
  slowTimer.unref?.()
  let outcome = 'ok'
  let errorText: string | undefined
  let bytes: number | undefined
  let phases: Record<string, number> | undefined
  let promptSize: Record<string, unknown> | undefined
  try {
    // Every request runs in a compile scope so compiler diagnostics are L2
    // lines in aspd's own log, never raw stderr text (T-15399); only compiles
    // report their phases.
    const recorded = await recordCompilePhases(() => handler(request), {
      measurePrompt: PHASED_METHODS.has(method),
      onDiagnostic: (event, data) =>
        log(formatAspdLogLine('warn', 'compile', event, { ...base, ...data })),
    })
    const result: unknown = recorded.result
    if (PHASED_METHODS.has(method)) {
      phases = recorded.phases
      promptSize = promptSizeData(result, request, options.releaseId, recorded.promptSize)
    }
    outcome = resultOutcome(result)
    errorText = resultError(result)
    bytes = replyBytes(result)
    if (bytes !== undefined && typeof result === 'object' && result !== null) {
      measuredReplyBytes.set(result, bytes)
    }
    return result
  } catch (error) {
    outcome = errorOutcome(error)
    errorText = clipError(error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    clearTimeout(slowTimer)
    const durationMs = round1(performance.now() - startedMs)
    setImmediate(() => {
      options.onAnswered()
      if (promptSize !== undefined) {
        log(formatAspdLogLine('info', 'compile', 'compile.prompt_size', promptSize))
      }
      log(
        formatAspdLogLine(
          durationMs >= slowRequestMs ? 'warn' : 'info',
          'rpc',
          'request.answered',
          {
            ...base,
            startedAt: startedAt.toISOString(),
            durationMs,
            outcome,
            ...(errorText !== undefined ? { error: errorText } : {}),
            ...(bytes !== undefined ? { replyBytes: bytes } : {}),
            ...(phases !== undefined && Object.keys(phases).length > 0 ? { phases } : {}),
          }
        )
      )
    })
  }
}
