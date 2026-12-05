import { AsyncLocalStorage } from 'node:async_hooks'
import { noteUsageCompile } from 'spaces-config/usage-metrics'

/**
 * Per-request compile phase timings (T-08787). A host such as aspd opens a
 * recording scope around one request; compiler code marks its phases with
 * `timeCompilePhase`. Outside a scope marking is a pass-through, so in-process
 * compiles (HRC, CLI) pay nothing.
 *
 * The same scope carries the host's diagnostic sink (T-15399): compiler
 * fallbacks report through `reportCompileDiagnostic`, which a host turns into
 * its own structured log line. Outside a scope the diagnostic stays the
 * `[asp-diag]` text on stderr that CLI and in-process callers have always seen.
 */
export type CompilePhaseTimings = Record<string, number>

/** A host's receiver for one compiler diagnostic: a stable event name and its fields. */
export type CompileDiagnosticSink = (event: string, data: Record<string, unknown>) => void

export interface CompilePromptSection {
  surface: string
  name: string
  ordinal: number
  bytes: number
}

export interface CompilePromptSize {
  identity?: { agentId: string; projectId?: string | undefined } | undefined
  callerInputBytes: number
  sections: CompilePromptSection[]
}

interface CompileScope {
  promptSize?: CompilePromptSize | undefined
  phases: CompilePhaseTimings
  diagnostic?: CompileDiagnosticSink | undefined
}

const scopeStore = new AsyncLocalStorage<CompileScope>()

/** Run `operation` with a fresh phase table; phases it marks land in the table. */
export async function recordCompilePhases<T>(
  operation: () => Promise<T>,
  options: { onDiagnostic?: CompileDiagnosticSink | undefined; measurePrompt?: boolean } = {}
): Promise<{ result: T; phases: CompilePhaseTimings; promptSize: CompilePromptSize | undefined }> {
  const phases: CompilePhaseTimings = {}
  const promptSize = options.measurePrompt ? { callerInputBytes: 0, sections: [] } : undefined
  const result = await scopeStore.run(
    { phases, diagnostic: options.onDiagnostic, promptSize },
    operation
  )
  return { result, phases, promptSize }
}

export function compilePromptSize(): CompilePromptSize | undefined {
  return scopeStore.getStore()?.promptSize
}

/**
 * Report a compiler diagnostic. `message` is the human sentence; `data` its
 * fields. A host scope with a sink receives `{ message, ...data }` under
 * `event`; otherwise one `[asp-diag] <message> key=<json>...` line goes to stderr.
 */
export function reportCompileDiagnostic(
  event: string,
  message: string,
  data: Record<string, unknown>
): void {
  const sink = scopeStore.getStore()?.diagnostic
  if (sink !== undefined) {
    sink(event, { message, ...data })
    return
  }
  const fields = Object.entries(data)
    .map(([key, value]) => ` ${key}=${JSON.stringify(value)}`)
    .join('')
  process.stderr.write(`[asp-diag] ${message}${fields}\n`)
}

/** Time one phase. Repeated names accumulate. */
export async function timeCompilePhase<T>(
  name: string,
  operation: () => Promise<T> | T
): Promise<T> {
  // A compile phase in this process is an in-process compile (usage metrics).
  noteUsageCompile('in-process')
  const phases = scopeStore.getStore()?.phases
  if (phases === undefined) return await operation()
  const startedAt = performance.now()
  try {
    return await operation()
  } finally {
    phases[name] = round((phases[name] ?? 0) + performance.now() - startedAt)
  }
}

/** Synchronous variant for phases with no await inside. */
export function timeCompilePhaseSync<T>(name: string, operation: () => T): T {
  noteUsageCompile('in-process')
  const phases = scopeStore.getStore()?.phases
  if (phases === undefined) return operation()
  const startedAt = performance.now()
  try {
    return operation()
  } finally {
    phases[name] = round((phases[name] ?? 0) + performance.now() - startedAt)
  }
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10
}
