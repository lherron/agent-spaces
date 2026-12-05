import {
  type AgentSystemPromptInspection,
  type ContextResolverContext,
  type ResolvedContextSection,
  interpolateVariables,
} from 'spaces-runtime'
import { type CompilePromptSize, compilePromptSize } from './compile-phases.js'

/** The launch string stays joined during interpolation. Only recognized replacements
 * move ownership, including a replacement whose match reaches into caller input. */
export function expandMeasuredLaunch(
  prompt: string,
  context: ContextResolverContext,
  source: { priming?: string | undefined; caller?: string | undefined; omit?: boolean | undefined }
): string {
  const measurement = compilePromptSize()
  if (measurement === undefined) return interpolateVariables(prompt, context)
  const primeEnd = source.omit || source.caller === '' ? 0 : (source.priming?.length ?? 0)
  const joined =
    source.priming !== undefined &&
    source.caller !== undefined &&
    source.caller !== '' &&
    !source.omit
  const callerStart = joined ? primeEnd + 2 : primeEnd
  let prime = Buffer.byteLength(prompt.slice(0, primeEnd))
  let caller = Buffer.byteLength(prompt.slice(callerStart))
  const expanded = interpolateVariables(prompt, context, (start, end, replacement) => {
    if (start < primeEnd) prime -= Buffer.byteLength(prompt.slice(start, Math.min(end, primeEnd)))
    if (end > callerStart) {
      caller +=
        Buffer.byteLength(String(replacement)) -
        Buffer.byteLength(prompt.slice(Math.max(start, callerStart), end))
    } else {
      prime += Buffer.byteLength(String(replacement))
    }
  })
  recordLaunchSize(measurement, prime, caller)
  return expanded
}

export function recordLaunchSize(
  measurement: CompilePromptSize | undefined,
  prime: number,
  caller: number
): void {
  if (measurement === undefined) return
  measurement.callerInputBytes = caller
  addPromptSection(measurement, 'launch', 'priming', 0, prime)
}

function addPromptSection(
  measurement: CompilePromptSize,
  surface: string,
  name: string,
  ordinal: number,
  bytes: number
): void {
  if (bytes > 0) measurement.sections.push({ surface, name, ordinal, bytes })
}

function recordRenderedZone(
  measurement: CompilePromptSize,
  surface: string,
  sections: ResolvedContextSection[],
  options: { scoped?: boolean; trim?: string | undefined } = {}
): number {
  const rows = sections
    .filter(
      (section) =>
        section.included &&
        (options.scoped === undefined || Boolean(section.when?.taskField) === options.scoped)
    )
    .flatMap((section, index) => [
      ...(index === 0
        ? []
        : [{ name: `${section.zone}-separator`, ordinal: section.order, bytes: 7 }]),
      { name: section.zone, ordinal: section.order, bytes: section.bytes },
    ])
  if (options.trim !== undefined) {
    // The home adapter trims the outside of the joined zone. Attribute those
    // removals even when they cross a section boundary.
    const left = options.trim.trimStart()
    for (const [items, count] of [
      [rows, Buffer.byteLength(options.trim) - Buffer.byteLength(left)],
      [[...rows].reverse(), Buffer.byteLength(left) - Buffer.byteLength(left.trimEnd())],
    ] as const) {
      let remaining = count
      for (const row of items) {
        if (remaining === 0) break
        const removed = Math.min(row.bytes, remaining)
        row.bytes -= removed
        remaining -= removed
      }
    }
  }
  let total = 0
  for (const row of rows) {
    addPromptSection(measurement, surface, row.name, row.ordinal, row.bytes)
    total += row.bytes
  }
  return total
}

interface CliPromptObservation {
  measurement: CompilePromptSize
  inspection?: AgentSystemPromptInspection | undefined
  blockBytes?: number | undefined
  observe: (inspection: AgentSystemPromptInspection) => void
  block: (bytes: number) => void
}

export function observeCliPrompt(
  measurement: CompilePromptSize | undefined,
  identity: { agentId?: string | undefined; projectId?: string | undefined },
  fallbackAgentId: string
): CliPromptObservation | undefined {
  if (measurement === undefined) return undefined
  measurement.identity = {
    agentId: identity.agentId ?? fallbackAgentId,
    projectId: identity.projectId,
  }
  const observation: CliPromptObservation = {
    measurement,
    observe: (inspection) => {
      observation.inspection = inspection
    },
    block: (bytes) => {
      observation.blockBytes = bytes
    },
  }
  return observation
}

export function recordCliPromptSize(
  observation: CliPromptObservation | undefined,
  delivery:
    | { kind: 'claude' | 'other' }
    | {
        kind: 'codex'
        blockBytes?: number | undefined
        templateBytes: number
        prompt?: string | undefined
        reminder?: string | undefined
      }
): void {
  if (observation === undefined) return
  const { measurement, inspection } = observation
  if (delivery.kind === 'claude') {
    recordRenderedZone(measurement, 'system', inspection?.prompt.sections ?? [])
    return
  }
  if (delivery.kind !== 'codex') return

  const { blockBytes, templateBytes } = delivery
  // The generated bundle ends in exactly one newline. Inserting the context
  // block replaces that newline with two, and adds one after the block.
  const headerBytes = Buffer.byteLength('<!-- Generated by agent-spaces. -->\n')
  if (templateBytes > headerBytes || (templateBytes > 0 && blockBytes !== undefined)) {
    addPromptSection(measurement, 'codex-home', 'bundle', 0, templateBytes)
  }
  if (blockBytes !== undefined) {
    const promptBytes = recordRenderedZone(
      measurement,
      'codex-home',
      inspection?.prompt.sections ?? [],
      { scoped: false, trim: delivery.prompt }
    )
    const reminderBytes = recordRenderedZone(
      measurement,
      'codex-home',
      inspection?.reminder.sections ?? [],
      { scoped: false, trim: delivery.reminder }
    )
    addPromptSection(
      measurement,
      'codex-home',
      'framing',
      0,
      blockBytes - promptBytes - reminderBytes + (templateBytes === 0 ? 1 : 2)
    )
  }
  if (inspection?.taskScoped !== undefined) {
    recordRenderedZone(
      measurement,
      'codex-developer',
      [...inspection.prompt.sections, ...inspection.reminder.sections],
      { scoped: true }
    )
  }
}
