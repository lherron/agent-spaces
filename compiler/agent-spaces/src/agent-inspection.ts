import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { type RuntimePlacement, buildRuntimeBundleRef, parseAgentProfile } from 'spaces-config'
import { isHarnessId } from 'spaces-config'
import { pathMarker } from 'spaces-config/path-markers'
import {
  type InspectAgentSystemPromptInput,
  type NormalizedAgentInspectionEvaluationContext,
  type ResolvedContextSection,
  inspectAgentSystemPrompt,
  normalizeAgentInspectionEvaluationContext,
  recordAgentSystemPromptServiceProbes,
} from 'spaces-runtime'
import {
  type AgentInspectionDiagnostic,
  type AgentInspectionEvaluationContext,
  type AgentInspectionFreshness,
  type AgentInspectionIdentity,
  type AgentInspectionJsonValue,
  type AgentInspectionPart,
  type AgentInspectionProvenance,
  type AgentInspectionRequest,
  type AgentInspectionResult,
  type CompileDiagnostic,
  type HarnessId,
  type HrcTaskContext,
  type RuntimeCompileRequest,
  type RuntimeCompileResponse,
  createCanonicalHasher,
  validateAgentInspectionRequest,
  validateAgentInspectionResult,
} from 'spaces-runtime-contracts'

import { compileRuntimePlan } from './compile-runtime-plan.js'
import { HARNESS_CATALOG } from './harness-selection/catalog.js'
import {
  PreparationContextMismatchError,
  buildPreparationExecutionContext,
  placementFromDeclaration,
  promptSourcesForDeclaration,
} from './preparation-execution-context.js'
import {
  type RuntimeDeclarationContext,
  type RuntimeDeclarationOptions,
  resolveRuntimeDeclaration,
} from './runtime-declaration.js'

export type AgentCatalogDiagnostic = {
  severity: 'info' | 'warning' | 'error'
  code: string
  message: string
}

export type AgentCatalogRow = {
  agentId: string
  displayName: string
  avatarUrl?: string | undefined
  role: string | null
  threadCapable?: boolean | undefined
  sourceAvailability: {
    profile: boolean
    soul: boolean
    contextTemplate: boolean
  }
  defaultContextSummary?:
    | {
        projectId: string
        mode: string
        lane: string
        harness: string
        presentation: boolean
      }
    | undefined
  diagnostics: AgentCatalogDiagnostic[]
  warningCount: number
  errorCount: number
}

export type AgentCatalogResult = { agents: AgentCatalogRow[] }

export type AgentInspectionOperationOutcome =
  | { ok: true; inspection: AgentInspectionResult }
  | { ok: false; diagnostics: AgentCatalogDiagnostic[] }

type CompileRuntimePlan = (
  request: RuntimeCompileRequest,
  options?: {
    compileContext?: AgentInspectionEvaluationContext['compileContext'] | undefined
    materializeCodexRuntimeHome?: boolean | undefined
  }
) => Promise<RuntimeCompileResponse>

export type InspectAgentForContextOptions = {
  compileRuntimePlan?: CompileRuntimePlan | undefined
  /**
   * Runtime-placement inspection only: the preparation execution context's
   * prompt input, so parts render exactly as launch preparation renders.
   */
  promptInput?: InspectAgentSystemPromptInput | undefined
}

export type InspectRuntimePlacementOptions = RuntimeDeclarationOptions & {
  compileRuntimePlan?: CompileRuntimePlan | undefined
  serviceProbeResponses?: AgentInspectionEvaluationContext['serviceProbeInputs']['responses']
  scaffoldPackets?: AgentInspectionEvaluationContext['scaffoldPackets']
}

export async function inspectRuntimePlacement(
  request: Record<string, unknown>,
  options: InspectRuntimePlacementOptions = {}
): Promise<Record<string, unknown>> {
  try {
    const response = await inspectResolvedRuntimePlacement(request, options)
    pathMarker('placement.inspect', placementInspectOutcome(response))
    return response
  } catch (error) {
    pathMarker('placement.inspect', 'threw')
    throw error
  }
}

function placementInspectOutcome(response: Record<string, unknown>): string {
  const declaration = response['declaration'] as Record<string, unknown> | undefined
  if (response['ok'] === true) {
    const provisioning = declaration?.['provisioning'] as { effectiveHarness?: unknown } | undefined
    return provisioning?.effectiveHarness === undefined ? 'ok:defaulted' : 'ok:declared'
  }
  const failure = declaration?.['failure'] as { code?: unknown } | undefined
  const resolution = declaration?.['resolution'] as { code?: unknown } | undefined
  return String(failure?.code ?? resolution?.code ?? 'unknown')
}

async function inspectResolvedRuntimePlacement(
  request: Record<string, unknown>,
  options: InspectRuntimePlacementOptions
): Promise<Record<string, unknown>> {
  if (request['schemaVersion'] !== 'aspc-inspect-runtime-placement-request/v1') {
    return {
      schemaVersion: 'aspc-inspect-runtime-placement-response/v1',
      ok: false,
      declaration: {
        schemaVersion: 'aspc-resolve-runtime-declaration-response/v1',
        ok: false,
        failure: {
          kind: 'incompatible',
          code: 'unsupported_schema',
          message: 'Unsupported runtime placement inspection schema',
        },
      },
    }
  }
  const declaration = await resolveRuntimeDeclaration(
    {
      schemaVersion: 'aspc-resolve-runtime-declaration-request/v1',
      context: request['context'] as RuntimeDeclarationContext,
    },
    options
  )
  if (declaration['ok'] !== true) {
    return {
      schemaVersion: 'aspc-inspect-runtime-placement-response/v1',
      ok: false,
      declaration,
    }
  }

  const context = request['context'] as RuntimeDeclarationContext
  const resolvedPlacement = declaration['placement'] as RuntimePlacement
  const sources = declaration['agentSources'] as Record<string, unknown>
  const provisioning = declaration['provisioning'] as {
    effectiveHarness?: string | undefined
  }
  const declaredHarness = provisioning['effectiveHarness']
  if (declaredHarness !== undefined && !isHarnessId(declaredHarness)) {
    throw new Error(`Unsupported inspection harness ${declaredHarness}`)
  }
  const effectiveHarness: HarnessId = declaredHarness ?? 'agent-harness'
  pathMarker(
    'placement.scaffold-fallback',
    resolvedPlacement.scaffoldPackets !== undefined
      ? 'declared'
      : options.scaffoldPackets
        ? 'service-options'
        : 'none'
  )
  const placement = placementFromDeclaration(
    {
      ...resolvedPlacement,
      ...(resolvedPlacement.scaffoldPackets === undefined && options.scaffoldPackets
        ? { scaffoldPackets: options.scaffoldPackets as RuntimePlacement['scaffoldPackets'] }
        : {}),
    },
    context,
    (request['preparationCorrelation'] as RuntimePlacement['correlation']) ?? {}
  )
  let preparation: ReturnType<typeof buildPreparationExecutionContext>
  try {
    preparation = buildPreparationExecutionContext(placement, {
      promptSources: promptSourcesForDeclaration(sources, options.environment),
      ambientEnv: options.environment,
      identityHints: {
        agentId: context.agentId,
        projectId: declaration['markerProjectId'] as string | undefined,
        taskId: context.taskId,
      },
      taskContext: request['preparationTaskContext'] as HrcTaskContext | undefined,
    })
  } catch (error) {
    if (error instanceof PreparationContextMismatchError) {
      return {
        schemaVersion: 'aspc-inspect-runtime-placement-response/v1',
        ok: false,
        declaration: {
          schemaVersion: 'aspc-resolve-runtime-declaration-response/v1',
          ok: false,
          failure: { kind: 'incompatible', code: error.code, message: error.message },
        },
      }
    }
    throw error
  }
  // NodeJS.ProcessEnv permits undefined values in memory, but the frozen
  // inspection contract represents the executable environment: only strings
  // can cross that boundary, and an undefined entry is equivalent to absence.
  const environment = Object.fromEntries(
    Object.entries(preparation.execEnv).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  )
  const nowIso = (options.now?.() ?? new Date()).toISOString()
  const projectRoot = placement.projectRoot ?? context.cwd
  const projectId = preparation.identity.projectId ?? basename(projectRoot)
  const identifiers = {
    agentId: context['agentId'],
    agentName: context['agentId'],
    projectId,
    mode: context['runMode'],
    scope: `agent:${context['agentId']}:project:${projectId}`,
    ...(preparation.identity.taskId ? { taskId: preparation.identity.taskId } : {}),
    lane: preparation.identity.lane ?? 'primary',
    harness: effectiveHarness,
    presentation: false,
  }
  const profilePath = join(placement.agentRoot, 'agent-profile.toml')
  const evaluationContext: AgentInspectionEvaluationContext = {
    schemaVersion: 'agent-inspection-evaluation-context/v2',
    identifiers,
    paths: {
      agentRoot: placement.agentRoot,
      agentsRoot: (sources['agentsRoot'] as string | undefined) ?? dirname(placement.agentRoot),
      projectRoot,
      cwd: context['cwd'],
    },
    nowIso,
    environment,
    predicateInputs: { cwd: context['cwd'], environment },
    execInputs: { cwd: projectRoot, environment },
    serviceProbeInputs: { responses: options.serviceProbeResponses ?? [] },
    scaffoldPackets: options.scaffoldPackets ?? [],
    agentProfile: (existsSync(profilePath)
      ? parseAgentProfile(readFileSync(profilePath, 'utf8'), profilePath)
      : parseAgentProfile('version = 4', profilePath)) as unknown as Record<string, unknown>,
    declaredOverrides: {},
    compileContext: {
      nowIso,
      idSalt: stableHash({ identifiers, environment }),
      toolchainManifest: { schemaVersion: 'agent-inspection-toolchain/v1', tools: [] },
    },
  }
  const inspectionOutcome = await inspectAgentForContext(
    {
      request: {
        schemaVersion: 'agent-inspection-request/v2',
        identifiers,
        declaredOverrides: {},
      },
      evaluationContext,
    },
    { compileRuntimePlan: options.compileRuntimePlan, promptInput: preparation.promptInput }
  )
  if (!inspectionOutcome.ok) {
    return {
      schemaVersion: 'aspc-inspect-runtime-placement-response/v1',
      ok: false,
      declaration: {
        schemaVersion: 'aspc-resolve-runtime-declaration-response/v1',
        ok: false,
        failure: {
          kind: 'unavailable',
          code: 'inspection_failed',
          message: inspectionOutcome.diagnostics.map((item) => item.message).join('; '),
        },
      },
    }
  }

  let prompt: Record<string, unknown>
  try {
    const inspected = await inspectAgentSystemPrompt(preparation.promptInput)
    prompt = inspected
      ? {
          state: 'present',
          value: {
            systemPrompt: inspected.prompt.content,
            systemPromptMode: inspected.prompt.mode,
            ...(inspected.reminder.content !== undefined
              ? { reminderContent: inspected.reminder.content }
              : {}),
            ...((declaration['priming'] as { content?: string } | undefined)?.content
              ? { primingPrompt: (declaration['priming'] as { content: string }).content }
              : {}),
            promptSectionSizes: normalizeSectionSizes(inspected.diagnostics.prompt.sectionSizes),
            reminderSectionSizes: normalizeSectionSizes(
              inspected.diagnostics.reminder.sectionSizes
            ),
            promptTotalChars: inspected.prompt.totalChars,
            reminderTotalChars: inspected.reminder.totalChars,
            totalContextChars: inspected.diagnostics.totalChars,
            ...(inspected.template.maxChars !== undefined
              ? { maxChars: inspected.template.maxChars }
              : {}),
            nearMaxChars: inspected.diagnostics.nearMaxChars,
          },
        }
      : { state: 'absent', code: 'prompt_not_declared' }
  } catch (error) {
    prompt = {
      state: 'invalid',
      code: 'prompt_resolution_failed',
      message: formatError(error),
      diagnostics: inspectionOutcome.inspection.diagnostics.filter(
        (item) => item.code === 'prompt_resolution_failed'
      ),
    }
  }
  return {
    schemaVersion: 'aspc-inspect-runtime-placement-response/v1',
    ok: true,
    declaration,
    inspection: inspectionOutcome.inspection,
    prompt,
    effectiveEnvironmentHash: preparation.effectiveEnvironmentHash,
  }
}

function normalizeSectionSizes(values: string[]): Array<{ name: string; chars: number }> {
  return values.map((value) => {
    const separator = value.lastIndexOf('=')
    const name = value.slice(0, separator)
    const chars = Number(value.slice(separator + 1))
    if (separator <= 0 || !Number.isSafeInteger(chars) || chars < 0) {
      throw new Error(`Invalid prompt section size diagnostic: ${value}`)
    }
    return { name, chars }
  })
}

const RUNTIME_PLAN_PROVENANCE: AgentInspectionProvenance = {
  contributions: [
    {
      kind: 'runtime-plan',
      sourceId: 'canonical-compile',
      sourceRef: 'agent-runtime-plan/v2',
    },
  ],
}

/**
 * Enumerate every source directory under the explicit agents root. Cataloging
 * parses profiles for metadata and diagnostics but deliberately performs no
 * runtime compile; contextual inspection owns that cost.
 */
export async function catalogAgentsForContext(input: {
  evaluationContext: unknown
}): Promise<AgentCatalogResult> {
  const { evaluationContext } = normalizeAgentInspectionEvaluationContext(input.evaluationContext)
  const entries = listAgentDirectories(evaluationContext.paths.agentsRoot)
  return {
    agents: entries.map((agentId) => catalogRow(agentId, evaluationContext)),
  }
}

/**
 * Enumerate the canonical source roster without inventing project context.
 * The caller must supply a producer-trusted root; consumers reach this only
 * through the identifier-only ASPC authority operation.
 */
export async function catalogAgentSources(input: {
  agentsRoot: string
  includeThreadCapability?: boolean | undefined
}): Promise<AgentCatalogResult> {
  return {
    agents: listAgentDirectories(input.agentsRoot).map((agentId) =>
      catalogRow(agentId, input.agentsRoot, input.includeThreadCapability)
    ),
  }
}

/**
 * Probe, live, the services the evaluation context's prompt template declares.
 * Its own `serviceProbeInputs` are ignored; pin the result there to inspect.
 */
export async function recordAgentInspectionServiceProbes(input: {
  evaluationContext: unknown
}): Promise<AgentInspectionEvaluationContext['serviceProbeInputs']['responses']> {
  return recordAgentSystemPromptServiceProbes(
    inspectionPromptInput(normalizeAgentInspectionEvaluationContext(input.evaluationContext))
  )
}

function inspectionPromptInput(
  normalized: NormalizedAgentInspectionEvaluationContext
): InspectAgentSystemPromptInput {
  const { identifiers, paths, scaffoldPackets, environment } = normalized.evaluationContext
  return {
    agentRoot: paths.agentRoot,
    agentsRoot: paths.agentsRoot,
    aspHome: dirname(paths.agentsRoot),
    projectRoot: paths.projectRoot,
    projectId: identifiers.projectId,
    agentId: identifiers.agentId,
    taskId: identifiers.taskId,
    lane: identifiers.lane,
    runMode: asRunMode(identifiers.mode),
    scaffoldPackets,
    env: environment,
    agentRootSearchPath: [paths.agentRoot, paths.agentsRoot],
    resolverContext: normalized.resolverContext,
  }
}

/**
 * Produce one consumer-independent inspection from one prompt-resolution report
 * and exactly one canonical runtime compile.
 */
export async function inspectAgentForContext(
  input: { request: unknown; evaluationContext: unknown },
  options: InspectAgentForContextOptions = {}
): Promise<AgentInspectionOperationOutcome> {
  const request = validateAgentInspectionRequest(input.request)
  const normalized = normalizeAgentInspectionEvaluationContext(input.evaluationContext)
  assertMatchingIdentity(request, normalized.evaluationContext)

  const resolutionDiagnostics: AgentInspectionDiagnostic[] = []
  let promptSections: ResolvedContextSection[] = []
  let initialPrompt = ''
  try {
    const inspected = await inspectAgentSystemPrompt(
      options.promptInput ?? inspectionPromptInput(normalized)
    )
    if (inspected !== undefined) {
      promptSections = [...inspected.prompt.sections, ...inspected.reminder.sections]
      initialPrompt = inspected.prompt.content
    }
  } catch (error) {
    resolutionDiagnostics.push({
      kind: 'resolution',
      severity: 'error',
      code: 'prompt_resolution_failed',
      message: formatError(error),
      partId: 'prompt:template:resolution',
    })
  }

  const compiler = options.compileRuntimePlan ?? compileRuntimePlan
  pathMarker(
    'compile.inspection',
    options.compileRuntimePlan === undefined ? 'inspection:direct' : 'inspection:service'
  )
  let response: RuntimeCompileResponse
  try {
    response = await compiler(
      buildInspectionCompileRequest(request, normalized.evaluationContext, initialPrompt),
      {
        compileContext: normalized.compileContext,
        materializeCodexRuntimeHome: false,
      }
    )
  } catch (error) {
    return {
      ok: false,
      diagnostics: [
        ...operationDiagnostics(resolutionDiagnostics),
        { severity: 'error', code: 'compiler_exception', message: formatError(error) },
      ],
    }
  }

  if (!response.ok) {
    return {
      ok: false,
      diagnostics: [
        ...operationDiagnostics(resolutionDiagnostics),
        ...response.diagnostics.map(operationCompileDiagnostic),
      ],
    }
  }

  const promptParts = promptSections.map(promptPart)
  if (resolutionDiagnostics.length > 0 && promptParts.length === 0) {
    promptParts.push({
      kind: 'prompt',
      partId: 'prompt:template:resolution',
      disposition: {
        kind: 'failed',
        source: { kind: 'compiler', stage: 'context-resolution' },
        reason: resolutionDiagnostics[0]?.message ?? 'Prompt resolution failed',
      },
      provenance: { contributions: [] },
      value: { zone: 'prompt', name: 'template:resolution', sourceType: 'inline', order: 0 },
    })
  }

  const parts = [...promptParts, ...runtimePlanParts(response.plan)]
  const failedPartIds = parts
    .filter((part) => part.disposition.kind === 'failed')
    .map((part) => part.partId)
  const diagnostics = [
    ...response.diagnostics.map(inspectionCompileDiagnostic),
    ...resolutionDiagnostics,
    ...parts.flatMap(failedResolutionDiagnostic),
  ]
  const inspection: AgentInspectionResult = {
    schemaVersion: 'agent-inspection/v2',
    identity: request.identifiers,
    parts,
    completeness:
      failedPartIds.length > 0
        ? { kind: 'partial', missingPartIds: failedPartIds }
        : { kind: 'complete' },
    freshness: inspectionFreshness(response.plan, request, normalized.evaluationContext),
    diagnostics: deduplicateDiagnostics(diagnostics),
  }
  return { ok: true, inspection: validateAgentInspectionResult(inspection) }
}

function catalogRow(
  agentId: string,
  context: AgentInspectionEvaluationContext | string,
  includeThreadCapability = false
): AgentCatalogRow {
  const agentsRoot = typeof context === 'string' ? context : context.paths.agentsRoot
  const root = join(agentsRoot, agentId)
  const profilePath = join(root, 'agent-profile.toml')
  const diagnostics: AgentCatalogDiagnostic[] = []
  let avatarUrl: string | undefined
  let displayName = agentId
  let role: string | null = null
  let threadCapable = false
  if (!existsSync(profilePath)) {
    diagnostics.push({
      severity: 'error',
      code: 'missing_agent_profile',
      message: `agent-profile.toml is missing for ${agentId}`,
    })
  } else {
    try {
      const profile = parseAgentProfile(readFileSync(profilePath, 'utf8'), profilePath)
      avatarUrl = profile.identity?.avatar
      displayName = profile.identity?.display ?? agentId
      role = profile.identity?.role ?? null
      threadCapable = profile.seats?.thread === true
    } catch (error) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid_agent_profile',
        message: formatError(error),
      })
    }
  }
  const defaultContextSummary =
    typeof context === 'string'
      ? undefined
      : {
          projectId: context.identifiers.projectId,
          mode: context.identifiers.mode,
          lane: context.identifiers.lane,
          harness: context.identifiers.harness,
          presentation: context.identifiers.presentation,
        }
  return {
    agentId,
    displayName,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    role,
    ...(includeThreadCapability === true ? { threadCapable } : {}),
    sourceAvailability: {
      profile: existsSync(profilePath),
      soul: existsSync(join(root, 'SOUL.md')),
      contextTemplate: existsSync(join(root, 'context-template.toml')),
    },
    ...(defaultContextSummary !== undefined ? { defaultContextSummary } : {}),
    diagnostics,
    warningCount: diagnostics.filter(({ severity }) => severity === 'warning').length,
    errorCount: diagnostics.filter(({ severity }) => severity === 'error').length,
  }
}

function listAgentDirectories(agentsRoot: string): string[] {
  try {
    return readdirSync(agentsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((agentId) => existsSync(join(agentsRoot, agentId, 'agent-profile.toml')))
      .sort((left, right) => left.localeCompare(right))
  } catch {
    return []
  }
}

function assertMatchingIdentity(
  request: AgentInspectionRequest,
  context: AgentInspectionEvaluationContext
): void {
  const issues = Object.entries(request.identifiers)
    .filter(([key, value]) => context.identifiers[key as keyof AgentInspectionIdentity] !== value)
    .map(([key]) => ({
      path: `identifiers.${key}`,
      code: 'identity_mismatch',
      message: `request identifiers.${key} must match evaluationContext identifiers.${key}`,
    }))
  if (issues.length === 0) return
  const error = new Error(
    'Inspection request and evaluation context identities do not match'
  ) as Error & {
    issues: typeof issues
  }
  error.issues = issues
  throw error
}

function buildInspectionCompileRequest(
  request: AgentInspectionRequest,
  context: AgentInspectionEvaluationContext,
  initialPrompt: string
): RuntimeCompileRequest {
  const seed = stableHash({ request, context })
  const identity = {
    requestId: `request_${seed}`,
    operationId: `runtimeOperation_${seed}`,
    hostSessionId: `hostSession_${seed}`,
    generation: 1,
    runtimeId: `runtime_${seed}`,
    invocationId: `inv_${seed}`,
    initialInputId: `input_${seed}`,
    runId: `run_${seed}`,
    traceId: `trace_${seed}`,
    idempotencyKey: `agent-inspection:${seed}`,
  } as RuntimeCompileRequest['identity']
  const harness = requestedHarness(request.identifiers.harness)
  return {
    schemaVersion: 'agent-runtime-compile-request/v2',
    agent: { id: request.identifiers.agentId },
    identity,
    placement: {
      kind: 'agent-inspection',
      root: context.paths.projectRoot,
      targetDir: context.paths.cwd,
      agentRoot: context.paths.agentRoot,
      // The compile resolves project spaces, project targets and the prompt's
      // agent-root search path from placement.projectRoot; without it an agent
      // whose target composes a project space failed inspection (T-11951).
      ...(context.paths.projectRoot ? { projectRoot: context.paths.projectRoot } : {}),
      bundle: buildRuntimeBundleRef({
        agentName: request.identifiers.agentId,
        agentRoot: context.paths.agentRoot,
        projectRoot: context.paths.projectRoot,
      }),
      correlation: {
        sessionRef: {
          scopeRef: request.identifiers.scope,
          laneRef: request.identifiers.lane,
        },
        hostSessionId: identity.hostSessionId,
      },
    },
    requested: {
      harness: harness.id,
      modelProvider: harness.provider,
      model: request.declaredOverrides.modelId,
      reasoningEffort: request.declaredOverrides.reasoningEffort,
      presentation: request.identifiers.presentation,
    },
    // No taskContext: inspection shows what a real launch with these inputs
    // shows, and never synthesizes task metadata (T-09860).
    materialization: { initialPrompt },
    hrcPolicy: {
      permissionPolicy: { mode: 'deny', audit: true },
      exposurePolicy: { mode: 'none' },
      observability: { traceId: identity.traceId },
      capabilityPolicy: {
        allowDegrade: false,
        requireBrokerDefaultForCodexHeadless: true,
      },
    },
    correlation: {
      requestId: identity.requestId,
      operationId: identity.operationId,
      hostSessionId: identity.hostSessionId,
      generation: identity.generation,
      runtimeId: identity.runtimeId,
      invocationId: identity.invocationId,
      runId: identity.runId,
      traceId: identity.traceId,
      appId: 'agent-spaces-inspection',
      appSessionKey: request.identifiers.scope,
      scopeRef: request.identifiers.scope,
      laneRef: request.identifiers.lane,
    },
  }
}

function promptPart(section: ResolvedContextSection): AgentInspectionPart {
  return {
    kind: 'prompt',
    partId: promptPartId(section),
    disposition: section.disposition,
    provenance: section.provenance,
    value: {
      zone: section.zone,
      name: section.name,
      sourceType: section.type,
      order: section.order,
      ...(section.included && section.content !== undefined ? { content: section.content } : {}),
    },
  }
}

function promptPartId(section: ResolvedContextSection): string {
  return `prompt:${section.zone}:${section.name}`
}

function runtimePlanParts(
  plan: Extract<RuntimeCompileResponse, { ok: true }>['plan']
): AgentInspectionPart[] {
  const parts: AgentInspectionPart[] = [
    {
      kind: 'capability',
      partId: 'capability:runtime-plan',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: { capabilityId: 'runtime-plan', enabled: true },
    },
    {
      kind: 'runtime-setting',
      partId: 'runtime-setting:locked-env-keys',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: { settingId: 'locked-env-keys', value: plan.lockedEnv.lockedEnvKeys },
    },
    {
      kind: 'harness',
      partId: 'harness:selected',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: {
        family: plan.selection.harness,
        runtime: plan.execution.recipeId,
        provider: plan.selection.modelProvider,
      },
    },
    {
      kind: 'model',
      partId: 'model:selected',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: {
        provider: plan.selection.modelProvider,
        modelId: plan.selection.model,
        ...(plan.selection.reasoningEffort !== undefined
          ? { reasoningEffort: plan.selection.reasoningEffort }
          : {}),
      },
    },
    {
      kind: 'artifact',
      partId: 'artifact:bundle',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: {
        artifactKind: 'bundle',
        bundleIdentity: plan.artifacts.bundleIdentity,
        ...(plan.artifacts.lockHash !== undefined ? { identity: plan.artifacts.lockHash } : {}),
      },
    },
  ]
  const env = plan.lockedEnv.lockedEnvKeys.includes('ZDOTDIR')
    ? plan.execution.dispatchRequest.startRequest.spec.process.lockedEnv
    : undefined
  if (env?.['ZDOTDIR']) {
    const manifestPath = plan.artifacts.materializedBundleRoot
      ? join(plan.artifacts.materializedBundleRoot, '.asp-materialized.json')
      : undefined
    const manifest =
      manifestPath && existsSync(manifestPath)
        ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { pathExclude?: string[] })
        : undefined
    parts.push({
      kind: 'runtime-setting',
      partId: 'runtime-setting:path-exclude',
      disposition: { kind: 'effective' },
      provenance: RUNTIME_PLAN_PROVENANCE,
      value: {
        settingId: 'path-exclude',
        value: {
          exclude: manifest?.pathExclude ?? [],
          zdotdir: env['ZDOTDIR'],
          ...(env['CLAUDE_ENV_FILE'] ? { claudeEnvFile: env['CLAUDE_ENV_FILE'] } : {}),
        },
      },
    })
  }
  parts.push({
    kind: 'execution-profile',
    partId: `execution-profile:${plan.execution.profile.profileId}`,
    disposition: { kind: 'effective' },
    provenance: RUNTIME_PLAN_PROVENANCE,
    value: {
      profileId: plan.execution.profile.profileId,
      controllerKind: plan.execution.driver,
      configuration: { recipeId: plan.execution.recipeId },
    },
  })
  return parts
}

function inspectionFreshness(
  plan: Extract<RuntimeCompileResponse, { ok: true }>['plan'],
  request: AgentInspectionRequest,
  context: AgentInspectionEvaluationContext
): AgentInspectionFreshness {
  const expectedLockHash = plan.resolvedBundle.lockHash
  const actualLockHash = plan.artifacts.lockHash
  if (
    expectedLockHash !== undefined &&
    actualLockHash !== undefined &&
    expectedLockHash !== actualLockHash
  ) {
    return {
      kind: 'stale',
      evaluatedAt: context.nowIso,
      reason: 'Compiled artifact lock hash differs from the resolved bundle lock hash',
      expectedLockHash,
      actualLockHash,
    }
  }
  const lockHash = actualLockHash ?? expectedLockHash
  if (lockHash === undefined) {
    return { kind: 'unknown', reason: 'The canonical compile produced no lock hash' }
  }
  return {
    kind: 'fresh',
    evaluatedAt: context.nowIso,
    compileId: plan.compileId,
    planHash: plan.planHash,
    lockHash,
    bundleIdentity: plan.artifacts.bundleIdentity,
    contextHash: stableHash({ request, context }),
  }
}

function inspectionCompileDiagnostic(diagnostic: CompileDiagnostic): AgentInspectionDiagnostic {
  return {
    kind: 'compile',
    severity: diagnostic.level,
    code: diagnostic.code,
    message: diagnostic.message,
  }
}

function operationCompileDiagnostic(diagnostic: CompileDiagnostic): AgentCatalogDiagnostic {
  return { severity: diagnostic.level, code: diagnostic.code, message: diagnostic.message }
}

function operationDiagnostics(diagnostics: AgentInspectionDiagnostic[]): AgentCatalogDiagnostic[] {
  return diagnostics.map(({ severity, code, message }) => ({ severity, code, message }))
}

function failedResolutionDiagnostic(part: AgentInspectionPart): AgentInspectionDiagnostic[] {
  if (part.disposition.kind !== 'failed') return []
  return [
    {
      kind: 'resolution',
      severity: 'error',
      code: 'part_resolution_failed',
      message: part.disposition.reason,
      partId: part.partId,
    },
  ]
}

function deduplicateDiagnostics(
  diagnostics: AgentInspectionDiagnostic[]
): AgentInspectionDiagnostic[] {
  const seen = new Set<string>()
  return diagnostics.filter((diagnostic) => {
    const key = `${diagnostic.kind}:${diagnostic.code}:${diagnostic.message}:${'partId' in diagnostic ? (diagnostic.partId ?? '') : ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Inspection seed/contextHash digest.
 *
 * Delegates to the single shared canonical-JSON implementation in
 * spaces-runtime-contracts (codepoint key ordering, no ICU/locale input) so the
 * inspection hash cannot drift from every other hash-material serializer.
 */
const canonicalHasher = createCanonicalHasher()

function stableHash(value: AgentInspectionJsonValue | object): string {
  return canonicalHasher.hash(value).value
}

function asRunMode(value: string): 'query' | 'heartbeat' | 'task' | 'maintenance' {
  if (value === 'heartbeat' || value === 'task' || value === 'maintenance') return value
  return 'query'
}

function requestedHarness(value: string): {
  id: RuntimeCompileRequest['requested']['harness']
  provider: RuntimeCompileRequest['requested']['modelProvider']
} {
  const id = isHarnessId(value) ? value : undefined
  if (id === undefined) throw new Error(`Unsupported inspection harness ${value}`)
  return { id, provider: HARNESS_CATALOG[id].defaultModelProvider }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
