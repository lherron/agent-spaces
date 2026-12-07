/**
 * spaces-execution: Run-time volatility
 *
 * This package provides all runtime execution functionality:
 * - Claude CLI detection and invocation
 * - Harness adapters for the four canonical public harnesses
 * - Running agents with plugins
 * - Install/materialize with harness support
 */

import {
  type BuildResult,
  type BuildOptions as ConfigBuildOptions,
  type InstallOptions as ConfigInstallOptions,
  type MaterializeFromRefsOptions as ConfigMaterializeFromRefsOptions,
  type InstallResult,
  type LockFile,
  type MaterializeFromRefsResult,
  type TargetMaterializationResult,
  build as configBuild,
  buildAll as configBuildAll,
  install as configInstall,
  materializeFromRefs as configMaterializeFromRefs,
  materializeTarget as configMaterializeTarget,
} from 'spaces-config'
import { DEFAULT_HARNESS } from 'spaces-config'
import { pathMarker } from 'spaces-config/path-markers'
import { noteUsageCompile } from 'spaces-config/usage-metrics'

import { harnessRegistry } from './harness/index.js'

// Claude CLI wrapper
export * from './claude/index.js'

// Unified session interface
export * from 'spaces-runtime/session'

// Claude Agent SDK session helpers
export * from './agent-sdk/index.js'

// Codex app-server session helpers (CodexSession removed — import directly from spaces-harness-codex/codex-session)
export type { CodexSessionConfig } from 'spaces-harness-codex/codex-session'

// Pi SDK session types only — runtime exports (PiSession, loadPiSdkBundle,
// createPermissionHook) must be imported directly from
// 'spaces-harness-pi-sdk/pi-session' to avoid barrel import at startup.
export type {
  LoadPiSdkBundleOptions,
  PiAgentSessionEvent,
  PiHookEventBusAdapter,
  PiSdkBundleHookEntry,
  PiSdkBundleLoadResult,
  PiSdkBundleManifest,
  PiSdkContextFile,
  PiSessionConfig,
  PiSessionStartOptions,
  PiSessionState,
} from './pi-session/index.js'

// Harness adapters and registry
export * from './harness/index.js'

// Running (launching agents with plugins)
export {
  run,
  runWithPrompt,
  runInteractive,
  runGlobalSpace,
  runLocalSpace,
  isSpaceReference,
  detectAgentLocalComponents,
  prepareAgentToolRuntime,
  validateAgentTools,
  planPlacementRuntime,
  prepareCodexRuntimeHome,
  resolveCodexRuntimeHomePath,
  auditProjectModels,
  type AgentToolEnvResult,
  type AgentToolRuntimeContext,
  type ModelAuditRow,
  type RunOptions,
  type RunResult,
  type LaunchShape,
  type GlobalRunOptions,
  type PlanPlacementRuntimeOptions,
  type PlacementRuntimeModelResolution,
  type PlacementRuntimePlan,
} from './run.js'

// Terminal pager
export { paginate } from './pager.js'

// Prompt display formatting (shared by `asp run` and `hrc launch exec`)
export {
  displayPrompts,
  formatDisplayCommand,
  renderSection,
  renderKeyValueSection,
  type DisplayPromptOptions,
  type PromptSection,
  type PromptBudget,
} from './prompt-display.js'

/**
 * Install options (with automatic harness adapter resolution)
 */
export type InstallOptions = Omit<ConfigInstallOptions, 'adapter'> & {
  materializationIdentity?:
    | {
        agentId: string
        projectId: string
        frontend?: string | undefined
      }
    | undefined
}

/**
 * Install targets from project manifest.
 *
 * This wraps the config package's install function and automatically
 * provides the harness adapter from the execution package's registry.
 */
export async function install(options: InstallOptions): Promise<InstallResult> {
  const harnessId = options.harness ?? DEFAULT_HARNESS
  pathMarker('install.entry', `install:${harnessId}`)
  const adapter = harnessRegistry.getOrThrow(harnessId)
  return configInstall({ ...options, adapter })
}

/**
 * Materialize a single target to the ASP_HOME project bundle directory.
 *
 * This wraps the config package's materializeTarget function and automatically
 * provides the harness adapter from the execution package's registry.
 */
export async function materializeTarget(
  targetName: string,
  lock: LockFile,
  options: InstallOptions
): Promise<TargetMaterializationResult> {
  noteUsageCompile('in-process')
  const harnessId = options.harness ?? DEFAULT_HARNESS
  pathMarker('install.entry', `materializeTarget:${harnessId}`)
  const adapter = harnessRegistry.getOrThrow(harnessId)
  return configMaterializeTarget(targetName, lock, { ...options, adapter })
}

// Re-export other install-related types
export type {
  InstallResult,
  TargetMaterializationResult,
  BuildResult,
  MaterializeFromRefsResult,
} from 'spaces-config'

/**
 * Materialize-from-refs options (with automatic harness adapter resolution)
 */
export type MaterializeFromRefsOptions = Omit<ConfigMaterializeFromRefsOptions, 'adapter'> & {
  materializationIdentity?: InstallOptions['materializationIdentity'] | undefined
}

/**
 * Materialize spaces from explicit refs without reading project-agents.toml.
 *
 * This wraps the config package's materializeFromRefs function and automatically
 * provides the harness adapter from the execution package's registry.
 */
export async function materializeFromRefs(
  options: MaterializeFromRefsOptions
): Promise<MaterializeFromRefsResult> {
  noteUsageCompile('in-process')
  const harnessId = options.harness ?? DEFAULT_HARNESS
  pathMarker('install.entry', `materializeFromRefs:${harnessId}`)
  const adapter = harnessRegistry.getOrThrow(harnessId)
  return configMaterializeFromRefs({ ...options, adapter })
}

/**
 * Build options (with automatic harness adapter resolution)
 */
export type BuildOptions = Omit<ConfigBuildOptions, 'adapter'>

/**
 * Build (materialize) a target.
 *
 * This wraps the config package's build function and automatically
 * provides the harness adapter from the execution package's registry.
 */
export async function build(targetName: string, options: BuildOptions): Promise<BuildResult> {
  const harnessId = options.harness ?? DEFAULT_HARNESS
  pathMarker('install.entry', `build:${harnessId}`)
  const adapter = harnessRegistry.getOrThrow(harnessId)
  return configBuild(targetName, { ...options, adapter })
}

/**
 * Build all targets.
 *
 * This wraps the config package's buildAll function and automatically
 * provides the harness adapter from the execution package's registry.
 */
export async function buildAll(options: BuildOptions): Promise<Map<string, BuildResult>> {
  const harnessId = options.harness ?? DEFAULT_HARNESS
  pathMarker('install.entry', `buildAll:${harnessId}`)
  const adapter = harnessRegistry.getOrThrow(harnessId)
  return configBuildAll({ ...options, adapter })
}
