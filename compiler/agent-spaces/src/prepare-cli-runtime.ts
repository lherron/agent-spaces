import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'

import type { HarnessDetection, HarnessRunOptions, ResolvedPlacementContext } from 'spaces-config'
import {
  type RuntimePlacement,
  buildCodexAppServerLaunchDescriptor,
  getAspHome,
  resolvePlacementContext,
  sweepAspTempArtifacts,
  writeRuntimeSystemPromptArtifact,
} from 'spaces-config'
import { pathMarker } from 'spaces-config/path-markers'
import type { AttachmentRef, ContextResolverContext } from 'spaces-runtime'
import type { MaterializeResult } from 'spaces-runtime'
import { materializeSystemPrompt } from 'spaces-runtime'
import type { HrcTaskContext } from 'spaces-runtime-contracts'

import {
  buildPromptExpansionContext,
  combineBrokerPrompts,
  deriveHandleParts,
} from './broker-invocation.js'
import { type MaterializedSpec, materializeSpec } from './client-materialization.js'
import { CodedError, formatDisplayCommand } from './client-support.js'
import { UnsafeClaudeToolPolicyArgumentsError } from './compile-diagnostics.js'
import { compilePromptSize, reportCompileDiagnostic, timeCompilePhase } from './compile-phases.js'
import {
  expandMeasuredLaunch,
  observeCliPrompt,
  recordCliPromptSize,
} from './compile-prompt-size.js'
import { composeAgentLocalEnv } from './compose-agent-local-env.js'
import { catalogProcessImplementationForFrontend } from './harness-selection/catalog-projections.js'
import { preparePathFilter } from './path-filter.js'
import type {
  AgentSpacesRuntimeDependencies,
  CompilerPlacementRuntimePlan,
} from './placement-api.js'
import {
  type PreparationExecutionContext,
  type PreparationIdentityHints,
  type PreparationPromptSources,
  assertPreparationTaskContext,
  buildPreparationExecutionContext,
  promptSourcesForCompile,
  resolvePreparationIdentity,
} from './preparation-execution-context.js'
import type {
  BuildProcessInvocationSpecRequest,
  BuildProcessInvocationSpecResponse,
  HarnessContinuationRef,
  HarnessFrontend,
  InteractionMode,
  ProcessInvocationSpec,
} from './types.js'

export interface PreparedPlacementCliRuntime {
  placement: RuntimePlacement
  placementContext: ResolvedPlacementContext
  resolvedBundle: BuildProcessInvocationSpecResponse['resolvedBundle']
  runtimePlan: CompilerPlacementRuntimePlan
  materialized: MaterializedSpec
  systemPrompt?: MaterializeResult | undefined
  expandedPrompt?: string | undefined
  omitPriming: boolean
  imageAttachmentPaths: string[]
  runOptions: HarnessRunOptions
  detection: HarnessDetection
  commandPath: string
  args: string[]
  argv: string[]
  lockedEnv: Record<string, string>
  dispatchEnv: Record<string, string>
  env: Record<string, string>
  /** Ordered dirs to prepend to the launched process PATH (typed PATH mutation, NOT lockedEnv). */
  pathPrepend: string[]
  cwd: string
  displayCommand: string
  continuation?: HarnessContinuationRef | undefined
  codexAppServer?: ProcessInvocationSpec['codexAppServer'] | undefined
  /**
   * Task-scoped prompt content for a codex route (T-09860, EN-20252): kept out
   * of the shared CODEX_HOME AGENTS.md and delivered per invocation instead.
   */
  codexDeveloperInstructions?: string | undefined
  /** The one preparation execution context this launch was prepared under (T-08579). */
  preparation: PreparationExecutionContext
  warnings: string[]
}

export interface PreparePlacementCliRuntimeRequest {
  aspHome?: string | undefined
  provider: HarnessContinuationRef['provider']
  frontend: HarnessFrontend
  interactionMode: InteractionMode
  model?: string | undefined
  modelReasoningEffort?: string | undefined
  yolo?: boolean | undefined
  disallowedTools?: string[] | undefined
  toolPolicy?: 'none' | undefined
  continuation?: HarnessContinuationRef | undefined
  prompt?: string | undefined
  omitPriming?: boolean | undefined
  attachments?: AttachmentRef[] | undefined
  lockedEnv?: Record<string, string> | undefined
  dispatchEnv?: Record<string, string> | undefined
  codexHookEvents?: readonly string[] | undefined
  placement?: RuntimePlacement | undefined
  /** Fully pinned context resolution inputs for deterministic callers. */
  resolverContext?: ContextResolverContext | undefined
  /**
   * Prompt-source authority for a context surface (T-08579 §5.3). Absent, the
   * compile arm applies: explicit aspHome when supplied, else ambient.
   */
  promptSources?: PreparationPromptSources | undefined
  /** Context identity hints for a context surface (T-08579 §4.1). */
  identityHints?: PreparationIdentityHints | undefined
  /** Producer task context: typed task prompt facts only (T-09860). */
  taskContext?: HrcTaskContext | undefined
  /**
   * Inspection/preview compiles need the stable CODEX_HOME path in their plan,
   * but must not materialize that shared home. Launch preparation leaves this
   * unset and therefore continues to write it.
   */
  materializeCodexRuntimeHome?: boolean | undefined
}

function extractImageAttachmentPaths(attachments: AttachmentRef[] | undefined): string[] {
  if (!attachments) return []
  const paths: string[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'file' || !attachment.path) continue
    if (!isImageAttachment(attachment)) continue
    paths.push(attachment.path)
  }
  return paths
}

const IMAGE_ATTACHMENT_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tiff',
  '.tif',
  '.heic',
  '.heif',
  '.avif',
])
const TEMP_SWEEP_BUDGET_MS = 250

function isImageAttachment(attachment: AttachmentRef): boolean {
  if (attachment.contentType?.toLowerCase().startsWith('image/') === true) return true
  const ref = attachment.path ?? attachment.url
  if (!ref) return false
  const clean = ref.split('?')[0]?.split('#')[0] ?? ref
  return IMAGE_ATTACHMENT_EXTENSIONS.has(extname(clean).toLowerCase())
}

async function persistSystemPromptArtifact(
  aspHome: string,
  artifactRoot: string,
  systemPrompt: MaterializeResult
): Promise<MaterializeResult> {
  const artifact = await writeRuntimeSystemPromptArtifact({
    aspHome,
    artifactRoot,
    content: systemPrompt.content,
  })
  return {
    ...systemPrompt,
    path: artifact.systemPromptPath,
  }
}

/**
 * The agentchat discovery env folded into lockedEnv on the CLI path: ASP_PROJECT
 * and AGENTCHAT_ID, so tools like agentchat can discover their project and agent
 * context without a manual .env.local. ASP_PROJECT is the contract's project
 * discovery id (contracts/agent-scope/conformance, `locked` env cases).
 */
export function buildAgentchatEnv(
  placement: RuntimePlacement,
  handleParts: { projectId?: string | undefined }
): Record<string, string> {
  const agentchatEnv: Record<string, string> = {
    AGENTCHAT_ID: basename(placement.agentRoot),
  }
  if (placement.projectRoot) {
    agentchatEnv['ASP_PROJECT'] = handleParts.projectId ?? basename(resolve(placement.projectRoot))
  }
  return agentchatEnv
}

/**
 * Prepare placement-based CLI runtime state without choosing an output protocol.
 */
export async function preparePlacementCliRuntime(
  req: PreparePlacementCliRuntimeRequest,
  defaultAspHome?: string,
  defaultRegistryPath?: string,
  runtime?: AgentSpacesRuntimeDependencies
): Promise<PreparedPlacementCliRuntime> {
  if (runtime === undefined) {
    throw new Error('preparePlacementCliRuntime requires execution dependencies')
  }
  const placement = req.placement as RuntimePlacement
  const warnings: string[] = []
  // Refuse a contradictory identity before any preparation side effect.
  resolvePreparationIdentity(placement, req.identityHints)
  assertPreparationTaskContext(placement, req.taskContext)

  const implementation = catalogProcessImplementationForFrontend(req.frontend)
  if (implementation === undefined) {
    throw new CodedError(
      `No catalog process implementation for frontend ${req.frontend}`,
      'unsupported_frontend'
    )
  }
  pathMarker(
    'prepare.frontend',
    `${implementation.harness}:${implementation.frontend}:${req.interactionMode}`
  )

  // The physical process identity is a catalog projection, not a route fallback.
  if (req.provider !== implementation.provider) {
    throw new CodedError(
      `Provider mismatch: frontend "${req.frontend}" requires provider "${implementation.provider}" but got "${req.provider}"`,
      'provider_mismatch'
    )
  }

  if (
    req.continuation?.provider !== undefined &&
    req.continuation.provider !== implementation.provider
  ) {
    throw new CodedError(
      `Provider mismatch: frontend "${req.frontend}" is provider "${implementation.provider}" but continuation is provider "${req.continuation.provider}"`,
      'provider_mismatch'
    )
  }

  const placementContext = await timeCompilePhase('placement-context', () =>
    resolvePlacementContext({ ...placement, dryRun: true })
  )
  const { spec } = placementContext.materialization

  // Resolve placement to get audit metadata and materialization inputs
  const resolvedBundle = placementContext.resolvedBundle

  // Resolve effective cwd from placement
  const cwd = resolvedBundle.cwd

  const aspHome = req.aspHome ?? defaultAspHome ?? getAspHome()
  await timeCompilePhase('temp-sweep', () => sweepAspTempArtifactsWithinBudget(aspHome))
  const unresolvedRuntimePlan = await timeCompilePhase('plan-runtime', () =>
    runtime.planPlacementRuntime({
      placement,
      placementContext,
      execution: {
        harnessId: implementation.harness,
        adapter: runtime.getHarnessAdapter(implementation.harness),
        frontend: implementation.frontend,
        provider: implementation.provider,
      },
      aspHome,
      model: req.model,
      prompt: req.prompt,
      promptOverrideMode: 'exact',
      yolo: req.yolo,
      interactive: req.interactionMode === 'interactive',
      continuationKey: req.continuation?.key,
    })
  )
  const priming =
    req.continuation === undefined
      ? (unresolvedRuntimePlan.defaultRunOptions.prompt ??
        placementContext.materialization.effectiveConfig?.priming)
      : undefined
  const selectedLaunchPrompt = combineBrokerPrompts(priming, req.prompt, req.omitPriming ?? false)
  const runtimePlan: CompilerPlacementRuntimePlan = {
    ...unresolvedRuntimePlan,
    ...(selectedLaunchPrompt !== undefined ? { prompt: selectedLaunchPrompt } : {}),
    runOptions: {
      ...unresolvedRuntimePlan.runOptions,
      prompt: selectedLaunchPrompt,
    },
  }
  if (runtimePlan.harnessId !== implementation.harness) {
    throw new Error(
      `Runtime plan harness ${runtimePlan.harnessId} does not match catalog implementation ${implementation.harness}`
    )
  }
  if (!runtimePlan.model.ok) {
    throw new Error(
      `Model not supported for frontend ${req.frontend}: ${runtimePlan.model.modelId}`
    )
  }

  // Get adapter from registry and detect binary
  if (req.toolPolicy === 'none') {
    // Free-form arguments could override the tool/MCP flags or load other settings.
    const args = (runtimePlan.runOptions.extraArgs ?? [])[Symbol.iterator]()
    for (const arg of args) {
      if (arg === '-p' || arg === '--print' || arg === '--verbose') continue
      if (arg === '--output-format') {
        const format = args.next().value
        if (format === 'text' || format === 'json' || format === 'stream-json') continue
      }
      throw new UnsafeClaudeToolPolicyArgumentsError()
    }
  }

  const adapter = runtime.getHarnessAdapter(runtimePlan.harnessId)
  const detection = await timeCompilePhase('harness-detect', () => adapter.detect())
  if (!detection.available) {
    throw new Error(
      `Harness "${runtimePlan.harnessId}" is not available: ${detection.error ?? 'not found'}`
    )
  }

  // Detect agent-local skills/ and commands/ for materialization
  const agentLocalComponents = await timeCompilePhase('agent-local', () =>
    runtime.detectAgentLocalComponents(placement.agentRoot)
  )

  // Derive handle parts from the placement correlation, when present, so that
  // priming prompts and system prompt sections can reference {{agentId}},
  // {{projectId}}, {{taskId}}, {{handle}}, etc.
  const handleParts = deriveHandleParts(placement)
  const materializationIdentity =
    placement.bundle.kind === 'agent-project'
      ? (() => {
          if (!handleParts.agentId || !handleParts.projectId) {
            const fallbackProjectRoot =
              placement.projectRoot ??
              placement.cwd ??
              (placement.bundle.kind === 'agent-project' ? placement.bundle.projectRoot : undefined)
            pathMarker('prepare.identity', 'placement-fallback')
            reportCompileDiagnostic(
              'identity.placement-fallback',
              'agent-project materialization missing semantic scopeRef identity; falling back to placement fields',
              {
                agentId: placement.bundle.agentName,
                projectRoot: fallbackProjectRoot ?? 'missing-project',
              }
            )
            return {
              agentId: placement.bundle.agentName,
              projectId: fallbackProjectRoot
                ? basename(resolve(fallbackProjectRoot))
                : 'missing-project',
              frontend: req.frontend,
            }
          }
          pathMarker('prepare.identity', 'scope-ref')
          return {
            agentId: handleParts.agentId,
            projectId: handleParts.projectId,
            frontend: req.frontend,
          }
        })()
      : undefined
  if (materializationIdentity === undefined) pathMarker('prepare.identity', 'none')

  // Context-template exec sections run while the launch is compiled, before
  // the final adapter environment is composed. The one preparation execution
  // context gives them the canonical principal/project identity the launched
  // session will receive plus ambient tool discovery (PATH, HOME, credentials,
  // and *_FILE indirection). dispatchEnv is deliberately absent (T-08579).
  const preparation = buildPreparationExecutionContext(placement, {
    promptSources: req.promptSources ?? promptSourcesForCompile(req.aspHome ?? defaultAspHome),
    identityHints: req.identityHints,
    taskContext: req.taskContext,
  })

  // Unified materialization: use the shared placement context, then materialize the resolved spec.
  const materialized = await timeCompilePhase('materialize', () =>
    materializeSpec(spec, aspHome, runtimePlan.harnessId, {
      ...(defaultRegistryPath !== undefined ? { registryPathOverride: defaultRegistryPath } : {}),
      agentRoot: placement.agentRoot,
      projectRoot: placement.projectRoot,
      ...(placement.bundle.kind === 'agent-project'
        ? { materializationTargetName: placement.bundle.agentName }
        : {}),
      ...(materializationIdentity ? { materializationIdentity } : {}),
      agentLocalComponents,
      runtime,
    })
  )
  const launchOverlayDir = join(aspHome, 'tmp', 'launch-overlays', randomUUID())
  const promptSize = observeCliPrompt(
    compilePromptSize(),
    preparation.promptInput,
    basename(placement.agentRoot)
  )
  let systemPrompt: MaterializeResult | undefined
  try {
    const materializedSystemPrompt = await timeCompilePhase('system-prompt', () =>
      materializeSystemPrompt(launchOverlayDir, {
        ...preparation.promptInput,
        observeRenderedSections: promptSize?.observe,
        ...(req.resolverContext !== undefined ? { resolverContext: req.resolverContext } : {}),
      })
    )
    systemPrompt =
      materializedSystemPrompt !== undefined
        ? await persistSystemPromptArtifact(
            aspHome,
            // Tie prompt-file lifetime to the versioned bundle that compiled
            // plans already reference; .versions pruning owns both together.
            join(materialized.materialization.outputPath, '.asp-runtime-artifacts'),
            materializedSystemPrompt
          )
        : undefined
  } finally {
    await rm(launchOverlayDir, { recursive: true, force: true }).catch(() => {})
  }
  pathMarker(
    'prepare.system-prompt',
    systemPrompt === undefined
      ? 'absent'
      : systemPrompt.taskScoped === undefined
        ? 'materialized'
        : 'materialized:task-scoped'
  )

  // Bundle label = the LOGICAL target name (legacy `asp run` labels the bundle
  // with the agent/target name). Agent-project placements materialize under the
  // same agent-name target path, and loadTargetBundle uses the label for
  // launch-shape values like the claude remote-control session name
  // (`<targetName>-<project>`).
  const bundleLabel =
    placement.bundle.kind === 'agent-project' ? placement.bundle.agentName : materialized.targetName
  const bundle = await adapter.loadTargetBundle(
    materialized.materialization.outputPath,
    bundleLabel
  )

  const imageAttachmentPaths = extractImageAttachmentPaths(req.attachments)

  const expandedPrompt =
    runtimePlan.prompt !== undefined
      ? expandMeasuredLaunch(runtimePlan.prompt, buildPromptExpansionContext(placement), {
          priming,
          caller: req.prompt,
          omit: req.omitPriming,
        })
      : undefined
  // The visible launch/initial message is ONLY the priming/caller prompt for
  // every frontend. For codex, the system prompt + session reminder reach the
  // model via the runtime-home AGENTS.md (written under lock in
  // prepareCodexRuntimeHome), NOT by concatenating them ahead of the priming
  // prompt — that regression (T-03939) leaked the whole system prompt into the
  // first TUI message. The compiled system prompt is static per agent@project
  // (task-scoped identity removed from the `## Runtime scope` template section),
  // so baking it into the shared home is race-free under the fingerprint lock.
  const launchPrompt = expandedPrompt

  // Build run options for the adapter
  let runOptions: HarnessRunOptions = {
    ...runtimePlan.runOptions,
    ...(req.modelReasoningEffort !== undefined
      ? { modelReasoningEffort: req.modelReasoningEffort }
      : {}),
    // Only push --model onto argv when the model came from an explicit source
    // (requested CLI/model, a default run-option model, or a supported
    // effective-config model). Falling back to the adapter default for plan
    // metadata must NOT inject --model — legacy `asp run` omits it (e.g. codex,
    // governed by CODEX_HOME/config.toml).
    ...(runtimePlan.model.info.explicit ? { model: runtimePlan.model.info.model } : {}),
    ...(launchPrompt !== undefined ? { prompt: launchPrompt } : {}),
    ...(runtimePlan.yolo !== undefined ? { yolo: runtimePlan.yolo } : {}),
    ...(req.disallowedTools ? { disallowedTools: req.disallowedTools } : {}),
    ...(req.toolPolicy !== undefined ? { toolPolicy: req.toolPolicy } : {}),
    ...(handleParts.taskId !== undefined ? { taskId: handleParts.taskId } : {}),
    ...(handleParts.projectId !== undefined ? { projectId: handleParts.projectId } : {}),
    ...(imageAttachmentPaths.length > 0 ? { imageAttachments: imageAttachmentPaths } : {}),
    ...(systemPrompt
      ? {
          systemPrompt: systemPrompt.content,
          systemPromptMode: systemPrompt.mode,
          // Propagate the materialized session reminder so adapters that deliver
          // it on the launch argv (pi: --append-system-prompt) match legacy
          // `asp run`. The compiler materializes prompt+reminder from its own
          // bundle (single source); the legacy seam copied only content+mode and
          // silently dropped the reminder for pi (T-01824 real-binary divergence).
          ...(systemPrompt.reminderContent !== undefined
            ? { reminderContent: systemPrompt.reminderContent }
            : {}),
        }
      : {}),
  }

  // For codex frontends, prepare the stable runtime home directory so that
  // hrc run uses the same CODEX_HOME as asp run (codex-homes/<project>_<target>).
  // prepareCodexRuntimeHome syncs stable managed files + project trust and writes
  // the praesidium-context block (system prompt + reminder) into AGENTS.md inside
  // the home lock; the block hash is folded into the home fingerprint so the
  // shared home is rewritten only when the prompt material changes (race-free,
  // self-healing for stale blocks). Codex reads AGENTS.md on both interactive and
  // exec routes, so the model receives the system prompt without it appearing in
  // the visible launch message.
  let codexDeveloperInstructions: string | undefined
  if (implementation.harness === 'codex') {
    // The codex home is shared by every seat of this agent+project, so its
    // AGENTS.md takes only the task-invariant prompt (byte-identical to a
    // render with no task facts). Task-scoped sections — those gated by
    // `when.taskField` — travel per invocation as developerInstructions.
    const taskScoped = systemPrompt?.taskScoped
    codexDeveloperInstructions = taskScoped?.content
    const homePrompt =
      taskScoped === undefined
        ? {}
        : {
            systemPrompt: taskScoped.prompt,
            reminderContent: taskScoped.reminder,
          }
    const codexRunOptions = {
      ...runOptions,
      ...homePrompt,
      aspHome,
      interactive: req.interactionMode === 'interactive',
      ...(req.codexHookEvents !== undefined ? { codexHookEvents: req.codexHookEvents } : {}),
    }
    pathMarker(
      'prepare.codex-home',
      req.materializeCodexRuntimeHome === false ? 'read-only' : 'materialize'
    )
    const codexHomeDir =
      req.materializeCodexRuntimeHome === false
        ? resolveReadOnlyCodexRuntimeHome(runtime, bundle, codexRunOptions)
        : await runtime.prepareCodexRuntimeHome(bundle, codexRunOptions, promptSize?.block)
    recordCliPromptSize(promptSize, {
      kind: 'codex',
      blockBytes: promptSize?.blockBytes,
      templateBytes: bundle.codex?.agentsBytes ?? 0,
      prompt: codexRunOptions.systemPrompt,
      reminder: codexRunOptions.reminderContent,
    })
    runOptions = { ...runOptions, codexHomeDir }
  } else {
    recordCliPromptSize(promptSize, {
      kind: implementation.harness === 'claude' ? 'claude' : 'other',
    })
  }

  // Prepare harness-external workspace state (e.g. Claude workspace trust)
  // for the effective launch cwd; failures surface as warnings, never block.
  if (adapter.prepareWorkspace) {
    warnings.push(...(await adapter.prepareWorkspace(cwd)))
  }

  // Build argv and env using the adapter
  const args = adapter.buildRunArgs(bundle, runOptions)
  const adapterEnv = adapter.getRunEnv(bundle, runOptions)
  const commandPath = detection.path ?? runtimePlan.harnessId
  const argv = [commandPath, ...args]

  const agentchatEnv = buildAgentchatEnv(placement, handleParts)

  // Compose the agent-local env channels. The CLI path folds adapterEnv +
  // agentchatEnv into lockedEnv, and consumes the typed pathPrepend + tool
  // warnings.
  const composed = await composeAgentLocalEnv(
    {
      placement,
      agentLocalComponents,
      aspHome,
      adapterEnv,
      agentchatEnv,
      ...(req.lockedEnv !== undefined ? { reqLockedEnv: req.lockedEnv } : {}),
      ...(req.dispatchEnv !== undefined ? { reqDispatchEnv: req.dispatchEnv } : {}),
    },
    runtime
  )
  const lockedEnv = composed.lockedEnv
  const dispatchEnv = composed.dispatchEnv
  const env = composed.env
  const pathPrepend = composed.pathPrepend
  if (materialized.pathExclude?.length) {
    if (!materialized.scopeRoot) throw new Error('PATH exclusion requires a stable scope home')
    const zdotdir = await preparePathFilter(
      runOptions.codexHomeDir ?? materialized.scopeRoot,
      materialized.pathExclude,
      req.materializeCodexRuntimeHome !== false
    )
    lockedEnv['ZDOTDIR'] = zdotdir
    env['ZDOTDIR'] = zdotdir
    if (implementation.harness === 'claude') {
      // Claude replays a snapshot PATH after .zshenv. This documented file
      // executes after the snapshot and is separate from the filter because
      // SessionStart hooks may append exports to it.
      lockedEnv['CLAUDE_ENV_FILE'] = join(zdotdir, 'claude-env.zsh')
      env['CLAUDE_ENV_FILE'] = lockedEnv['CLAUDE_ENV_FILE']
    }
  }
  warnings.push(...composed.warnings)

  // Build display command
  const displayCommand = formatDisplayCommand(commandPath, args, adapterEnv)

  // Build continuation ref
  const continuation: HarnessContinuationRef | undefined = req.continuation
    ? { provider: runtimePlan.provider, key: req.continuation.key }
    : undefined

  // The headless codex app-server conveys the model via its descriptor (config),
  // NOT via CLI argv. Plan metadata records the RESOLVED model (including the
  // adapter default) even when it is not pushed onto a foreground argv — so the
  // descriptor must always receive the resolved model, independent of the
  // source-aware `runOptions.model` (which only carries an explicit model).
  const codexAppServer =
    req.frontend === 'codex-cli' && req.interactionMode === 'headless'
      ? buildCodexAppServerLaunchDescriptor({ ...runOptions, model: runtimePlan.model.info.model })
      : undefined

  return {
    placement,
    placementContext,
    resolvedBundle,
    runtimePlan,
    materialized,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(expandedPrompt !== undefined ? { expandedPrompt } : {}),
    omitPriming: req.omitPriming ?? false,
    imageAttachmentPaths,
    runOptions,
    detection,
    commandPath,
    args,
    argv,
    cwd,
    lockedEnv,
    dispatchEnv,
    env,
    pathPrepend,
    ...(continuation ? { continuation } : {}),
    displayCommand,
    ...(codexAppServer ? { codexAppServer } : {}),
    ...(codexDeveloperInstructions !== undefined ? { codexDeveloperInstructions } : {}),
    preparation,
    warnings,
  }
}

function resolveReadOnlyCodexRuntimeHome(
  runtime: AgentSpacesRuntimeDependencies,
  bundle: Parameters<AgentSpacesRuntimeDependencies['prepareCodexRuntimeHome']>[0],
  runOptions: HarnessRunOptions
): string {
  if (runtime.resolveCodexRuntimeHomePath === undefined) {
    throw new Error(
      'Runtime dependency resolveCodexRuntimeHomePath is required for read-only Codex preparation'
    )
  }
  return runtime.resolveCodexRuntimeHomePath(bundle, runOptions)
}

async function sweepAspTempArtifactsWithinBudget(aspHome: string): Promise<void> {
  const sweep = sweepAspTempArtifacts({ aspHome }).catch(() => undefined)
  await Promise.race([sweep, delay(TEMP_SWEEP_BUDGET_MS)])
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function toProcessInvocationSpec(
  prepared: PreparedPlacementCliRuntime,
  req: BuildProcessInvocationSpecRequest
): BuildProcessInvocationSpecResponse {
  const invocationSpec: ProcessInvocationSpec = {
    provider: prepared.runtimePlan.provider,
    frontend: req.frontend,
    argv: prepared.argv,
    cwd: prepared.cwd,
    env: prepared.env,
    interactionMode: req.interactionMode,
    ioMode: req.ioMode,
    ...(prepared.continuation ? { continuation: prepared.continuation } : {}),
    displayCommand: prepared.displayCommand,
    ...(prepared.systemPrompt ? { systemPromptFile: prepared.systemPrompt.path } : {}),
    prompts: {
      system: prepared.systemPrompt
        ? {
            content: prepared.systemPrompt.content,
            mode: prepared.systemPrompt.mode,
            sourcePath: prepared.systemPrompt.path,
          }
        : null,
      priming: prepared.expandedPrompt !== undefined ? { content: prepared.expandedPrompt } : null,
    },
    ...(prepared.codexAppServer ? { codexAppServer: prepared.codexAppServer } : {}),
  }

  return {
    spec: invocationSpec,
    resolvedBundle: prepared.resolvedBundle,
    ...(prepared.warnings.length > 0 ? { warnings: prepared.warnings } : {}),
  }
}
