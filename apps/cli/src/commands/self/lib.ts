/**
 * Shared helpers for `asp self` commands.
 *
 * WHY: the `self` family reads a live agent's runtime state from environment
 * variables (AGENT_LAUNCH_FILE, ASP_PLUGIN_ROOT, AGENTCHAT_ID, etc.) and
 * classifies the paths that went into composing the agent. Centralizing that
 * resolution here keeps each subcommand small and gives both clod and cody a
 * stable API surface.
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

import { parse as parseToml } from '@iarna/toml'

import { getAgentsRoot, getAspHome, resolveRootRelativeRef } from 'spaces-config'
import {
  type ContextResolverContext,
  type ContextTemplate,
  type DiscoveredContextTemplate,
  discoverContextTemplate,
  resolveContextTemplateDetailed,
} from 'spaces-runtime'

import { errorMessage } from '../../helpers.js'

/**
 * Lenient subset of the launch artifact. We read this read-only so missing
 * fields are tolerated.
 */
export interface LaunchArtifactLite {
  launchId?: string
  hostSessionId?: string
  generation?: number
  runtimeId?: string
  runId?: string
  harness?: string
  provider?: string
  argv?: string[]
  env?: Record<string, string>
  cwd?: string
  callbackSocketPath?: string
  spoolDir?: string
  correlationEnv?: Record<string, string>
  interactionMode?: string
  ioMode?: string
  lifecycleAction?: string
}

export interface PromptFragment {
  content: string
  mode: 'append' | 'replace'
}

export interface SelfContext {
  /** Agent slug (e.g. "clod"). */
  agentName: string | null
  projectId: string | null
  envSource: 'launch-artifact' | 'live-env' | 'none'
  injectedEnv: Record<string, string>
  lookup: (key: string) => string | null

  cwd: string
  agentsRoot: string
  agentRoot: string | null
  aspHome: string
  bundleRoot: string | null
  launchFilePath: string | null

  launch: LaunchArtifactLite | null
  launchReadError: string | null

  harness: string | null
  provider: string | null

  systemPrompt: PromptFragment | null
  primingPrompt: string | null
}

export type InspectionValueSource =
  | 'canonical'
  | 'compatibility'
  | 'authority'
  | 'derived'
  | 'absent'

export interface InspectionValue {
  key: string | null
  value: string | null
  source: InspectionValueSource
  derivedFrom?: string
}

export interface SelfInspection {
  identity: {
    agent: InspectionValue
    project: InspectionValue
    scope: InspectionValue
    session: InspectionValue
    task: InspectionValue
    lane: InspectionValue
  }
  collaboration: {
    principal: InspectionValue
    database: InspectionValue
    tokenFile: InspectionValue
  }
  authoritySource: {
    database: InspectionValue
    tokenFile: InspectionValue
  }
  compatibility: Record<string, string>
}

export interface ResolveSelfContextOptions {
  /** Override AGENT_LAUNCH_FILE. */
  launchFile?: string
  /** Override inferred agent slug. */
  target?: string
  /** Override ASP_HOME. */
  aspHome?: string
  /** Override agents root. */
  agentsRoot?: string
  /** Environment source (defaults to process.env). */
  env?: NodeJS.ProcessEnv
  /** Override cwd. */
  cwd?: string
}

export interface ResolveSelfTemplateContextOptions {
  runMode?: string | undefined
}

export interface SelfTemplateContext {
  discovered: DiscoveredContextTemplate
  template: ContextTemplate | null
  resolverContext: ContextResolverContext
  runMode: string
}

export type TemplateSourceKind =
  | 'agent-local'
  | 'shared-agents-root'
  | 'asp-home'
  | 'custom'
  | 'built-in'
  | 'none'

export interface TemplateSourceInfo {
  kind: TemplateSourceKind
  path: string | null
}

export type TemplateSection = ContextTemplate['promptSections'][number]

export interface SectionReport {
  zone: 'prompt' | 'reminder'
  name: string
  source: string
  chars: number
  bytes: number
  included: boolean
  when?: string | undefined
  error?: string | undefined
}

/**
 * Pull the system prompt out of argv. Claude uses `--append-system-prompt`;
 * other harnesses use `--system-prompt`. Mirrors the launcher argv contract.
 */
export function extractSystemPrompt(argv: readonly string[]): PromptFragment | null {
  const appendIdx = argv.indexOf('--append-system-prompt')
  if (appendIdx !== -1 && argv[appendIdx + 1] !== undefined) {
    return { content: argv[appendIdx + 1] as string, mode: 'append' }
  }
  const replaceIdx = argv.indexOf('--system-prompt')
  if (replaceIdx !== -1 && argv[replaceIdx + 1] !== undefined) {
    return { content: argv[replaceIdx + 1] as string, mode: 'replace' }
  }
  return null
}

/**
 * Pull the priming prompt. Convention is the value after the `--` separator.
 */
export function extractPrimingPrompt(argv: readonly string[]): string | null {
  const dashIdx = argv.indexOf('--')
  if (dashIdx === -1) return null
  const value = argv[dashIdx + 1]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Bundle layout: `<asp-home>/codex-homes/<scope>/bundles/<target>/<harness>/`.
 * The directory two levels up from the bundle root is the target slug.
 */
export function targetNameFromBundleRootPath(
  bundleRoot: string | undefined,
  options: { requireBundleLeaf?: boolean | undefined } = {}
): string | null {
  if (!bundleRoot) return null
  const targetDir = dirname(bundleRoot)
  // basename skips trailing separators. Reminder discovery requires a leaf.
  if (options.requireBundleLeaf && (bundleRoot.endsWith(sep) || bundleRoot.endsWith('/')))
    return null
  if (dirname(targetDir) === targetDir) return null
  const targetName = basename(targetDir)
  return targetName && targetName.length > 0 ? targetName : null
}

/**
 * Infer the agent target name from ASP_PLUGIN_ROOT.
 */
export function inferTargetFromBundleRoot(bundleRoot: string | undefined): string | null {
  return targetNameFromBundleRootPath(bundleRoot)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SHELL_NOISE_ENV_KEYS = new Set([
  '_',
  'COLORTERM',
  'COMMAND_MODE',
  'HOME',
  'LANG',
  'LOGNAME',
  'OLDPWD',
  'PATH',
  'PWD',
  'SHELL',
  'SHLVL',
  'SSH_AUTH_SOCK',
  'TEMP',
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  'TMP',
  'TMPDIR',
  'USER',
  'XPC_FLAGS',
  'XPC_SERVICE_NAME',
])

function isShellNoiseEnvKey(key: string): boolean {
  return SHELL_NOISE_ENV_KEYS.has(key) || key.startsWith('LC_')
}

export function filterInjectedEnv(env: Record<string, string> | undefined): Record<string, string> {
  const entries = Object.entries(env ?? {})
    .filter(
      ([key, value]) => key.length > 0 && !isShellNoiseEnvKey(key) && typeof value === 'string'
    )
    .sort(([left], [right]) => left.localeCompare(right))

  return Object.fromEntries(entries)
}

function filterLiveSelfEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return filterInjectedEnv(
    Object.fromEntries(
      Object.entries(env).filter(
        ([key, value]) =>
          typeof value === 'string' &&
          (key.startsWith('ASP_') ||
            key.startsWith('AGENT_') ||
            key.startsWith('HRC_') ||
            key === 'WRKQ_PRINCIPAL_REF' ||
            key === 'WRKQ_DB' ||
            key === 'WRKQD_TOKEN_FILE')
      )
    ) as Record<string, string>
  )
}

const COMPATIBILITY_ENV_KEYS = [
  'AGENTCHAT_ID',
  'AGENT_LANE_REF',
  'ASP_AGENT_ID',
  'ASP_PROJECT',
  'ASP_SCOPE_REF',
  'ASP_TASK_ID',
  'HRC_SESSION_REF',
  'HRC_RUN_ID',
  'HRC_HOST_SESSION_ID',
  'HRC_GENERATION',
  'HRC_RUNTIME_ID',
  'HRC_INVOCATION_ID',
  'HRC_INITIAL_INPUT_ID',
] as const

function absentInspectionValue(): InspectionValue {
  return { key: null, value: null, source: 'absent' }
}

function environmentInspectionValue(
  ctx: Pick<SelfContext, 'lookup'>,
  canonicalKey: string,
  compatibilityKeys: readonly string[] = []
): InspectionValue {
  const canonicalValue = ctx.lookup(canonicalKey)
  if (canonicalValue !== null)
    return { key: canonicalKey, value: canonicalValue, source: 'canonical' }

  for (const key of compatibilityKeys) {
    const value = ctx.lookup(key)
    if (value !== null) return { key, value, source: 'compatibility' }
  }

  return absentInspectionValue()
}

function derivedInspectionValue(
  key: string,
  value: string | null,
  derivedFrom: string
): InspectionValue {
  return value === null ? absentInspectionValue() : { key, value, source: 'derived', derivedFrom }
}

function authorityInspectionValue(ctx: Pick<SelfContext, 'lookup'>, key: string): InspectionValue {
  const value = ctx.lookup(key)
  return value === null ? absentInspectionValue() : { key, value, source: 'authority' }
}

/**
 * Build the stable, consumer-oriented portion of `asp self inspect`.
 *
 * HRC's `HRC_WRKQ_*` values are daemon authority inputs. Managed runtimes
 * receive their client-facing `WRKQ_*` equivalents. That authority mapping
 * overrides a local dotenv setting in HRC's managed-runtime injector, so the
 * inspection projection applies the same precedence.
 */
export function buildSelfInspection(
  ctx: Pick<SelfContext, 'lookup' | 'injectedEnv'>
): SelfInspection {
  const identity = {
    agent: environmentInspectionValue(ctx, 'AGENT_ID', ['AGENTCHAT_ID', 'ASP_AGENT_ID']),
    project: environmentInspectionValue(ctx, 'AGENT_PROJECT', ['ASP_PROJECT']),
    scope: environmentInspectionValue(ctx, 'AGENT_SCOPE_REF', ['ASP_SCOPE_REF']),
    session: environmentInspectionValue(ctx, 'AGENT_SESSION_REF', ['HRC_SESSION_REF']),
    task: environmentInspectionValue(ctx, 'AGENT_TASK', ['ASP_TASK_ID']),
    lane: environmentInspectionValue(ctx, 'AGENT_LANE', ['AGENT_LANE_REF']),
  }

  const authoritySource = {
    database: authorityInspectionValue(ctx, 'HRC_WRKQ_DB'),
    tokenFile: authorityInspectionValue(ctx, 'HRC_WRKQD_TOKEN_FILE'),
  }
  const explicitPrincipal = environmentInspectionValue(ctx, 'WRKQ_PRINCIPAL_REF')

  const collaboration = {
    principal:
      explicitPrincipal.source === 'canonical'
        ? explicitPrincipal
        : derivedInspectionValue(
            'WRKQ_PRINCIPAL_REF',
            identity.agent.value === null ? null : `agent:${identity.agent.value}`,
            identity.agent.key ?? 'agent identity'
          ),
    database:
      authoritySource.database.value === null
        ? environmentInspectionValue(ctx, 'WRKQ_DB')
        : derivedInspectionValue('WRKQ_DB', authoritySource.database.value, 'HRC_WRKQ_DB'),
    tokenFile:
      authoritySource.tokenFile.value === null
        ? environmentInspectionValue(ctx, 'WRKQD_TOKEN_FILE')
        : derivedInspectionValue(
            'WRKQD_TOKEN_FILE',
            authoritySource.tokenFile.value,
            'HRC_WRKQD_TOKEN_FILE'
          ),
  }

  const compatibility = Object.fromEntries(
    COMPATIBILITY_ENV_KEYS.flatMap((key) => {
      const value = ctx.lookup(key)
      return value === null ? [] : [[key, value]]
    })
  )

  return { identity, collaboration, authoritySource, compatibility }
}

export function redactSensitiveEnvironment(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      /(?:^|_)(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|API_KEY)(?:_|$)/.test(key) &&
      !key.endsWith('_FILE')
        ? '<redacted>'
        : value,
    ])
  )
}

function readAgentProfile(agentRoot: string | null): Record<string, unknown> | null {
  if (!agentRoot) {
    return null
  }

  const profilePath = join(agentRoot, 'agent-profile.toml')
  if (!existsSync(profilePath)) {
    return null
  }

  const parsed = parseToml(readFileSync(profilePath, 'utf8'))
  if (!isRecord(parsed)) {
    throw new Error(`Agent profile must parse to a TOML table: ${profilePath}`)
  }

  return parsed
}

/**
 * Read a file if it exists, otherwise return null. Shared by the `self prompt`
 * and `self explain` commands, which both read optional bundle artifacts
 * (system-prompt.md, session-reminder.md) that may legitimately be absent.
 */
export function readOptionalFile(path: string | null): string | null {
  if (!path || !existsSync(path)) {
    return null
  }
  return readFileSync(path, 'utf8')
}

/**
 * Read a launch artifact with lenient parsing. This tolerates missing fields
 * so introspection of older or partial artifacts still works.
 */
export function readLaunchArtifactLite(path: string): {
  artifact: LaunchArtifactLite | null
  error: string | null
} {
  try {
    const raw = readFileSync(path, 'utf-8')
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { artifact: null, error: `launch artifact is not an object: ${path}` }
    }
    return { artifact: parsed as LaunchArtifactLite, error: null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { artifact: null, error: message }
  }
}

/**
 * Resolve the full self-introspection context from environment and options.
 *
 * This is the primary entry point for every `asp self` subcommand. It returns
 * everything that can be derived without running any agent-spaces resolution
 * logic — pure read of env + launch artifact + bundle filesystem layout.
 */
export function resolveSelfContext(options: ResolveSelfContextOptions = {}): SelfContext {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()

  const launchFilePath = options.launchFile ?? env['AGENT_LAUNCH_FILE'] ?? null

  const { artifact: launch, error: launchReadError } =
    launchFilePath && existsSync(launchFilePath)
      ? readLaunchArtifactLite(launchFilePath)
      : {
          artifact: null,
          error: launchFilePath ? `launch file not found: ${launchFilePath}` : null,
        }

  const artifactEnv = filterInjectedEnv(launch?.env)
  const liveEnv = launch ? {} : filterLiveSelfEnv(env)
  const injectedEnv = launch ? artifactEnv : liveEnv
  const envSource = launch
    ? 'launch-artifact'
    : Object.keys(liveEnv).length > 0
      ? 'live-env'
      : 'none'
  const lookup = (key: string): string | null => injectedEnv[key] ?? null
  const aspHome = options.aspHome ?? lookup('ASP_HOME') ?? getAspHome()
  const agentsRoot = options.agentsRoot ?? lookup('ASP_AGENTS_ROOT') ?? getAgentsRoot() ?? aspHome
  const bundleRoot = lookup('ASP_PLUGIN_ROOT')
  const primingPromptEnv = lookup('ASP_PRIMING_PROMPT')

  const agentName =
    options.target ??
    lookup('AGENT_ID') ??
    lookup('AGENTCHAT_ID') ??
    lookup('ASP_AGENT_ID') ??
    inferTargetFromBundleRoot(bundleRoot ?? undefined)

  const agentRoot = agentName ? join(agentsRoot, agentName) : null

  const argv = launch?.argv ?? []
  const systemPrompt = extractSystemPrompt(argv)
  const primingFromArgv = extractPrimingPrompt(argv)
  const primingPrompt = primingFromArgv ?? primingPromptEnv

  return {
    agentName: agentName ?? null,
    projectId: lookup('AGENT_PROJECT') ?? lookup('ASP_PROJECT'),
    envSource,
    injectedEnv,
    lookup,

    cwd,
    agentsRoot,
    agentRoot,
    aspHome,
    bundleRoot,
    launchFilePath,

    launch,
    launchReadError,

    harness: launch?.harness ?? null,
    provider: launch?.provider ?? null,

    systemPrompt,
    primingPrompt,
  }
}

export function resolveSelfTemplateContext(
  ctx: SelfContext,
  options: ResolveSelfTemplateContextOptions = {}
): SelfTemplateContext {
  const syntheticAgentRoot = ctx.agentRoot ?? ctx.agentsRoot
  const discovered = discoverContextTemplate({
    agentRoot: syntheticAgentRoot,
    agentsRoot: ctx.agentsRoot,
    aspHome: ctx.aspHome,
  })

  const runMode = options.runMode ?? 'query'
  const resolverContext: ContextResolverContext = {
    agentRoot: syntheticAgentRoot,
    agentName: ctx.agentName ?? basename(syntheticAgentRoot),
    agentsRoot: discovered.agentsRoot,
    projectRoot: ctx.cwd,
    runMode,
    ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
  }

  if (discovered.profile.rawProfile) {
    resolverContext.agentProfile = discovered.profile.rawProfile
  } else {
    const profile = readAgentProfile(ctx.agentRoot)
    if (profile) {
      resolverContext.agentProfile = profile
    }
  }

  return {
    discovered,
    template: discovered.templateSource?.template ?? null,
    resolverContext,
    runMode,
  }
}

export function classifyTemplateSource(
  ctx: Pick<SelfContext, 'agentRoot' | 'agentsRoot' | 'aspHome'>,
  templatePath: string | null
): TemplateSourceInfo {
  if (!templatePath) {
    return { kind: 'built-in', path: null }
  }

  if (ctx.agentRoot && templatePath === join(ctx.agentRoot, 'context-template.toml')) {
    return { kind: 'agent-local', path: templatePath }
  }

  if (templatePath === join(ctx.agentsRoot, 'context-template.toml')) {
    return { kind: 'shared-agents-root', path: templatePath }
  }

  if (templatePath === join(ctx.aspHome, 'context-template.toml')) {
    return { kind: 'asp-home', path: templatePath }
  }

  return { kind: 'custom', path: templatePath }
}

export function describeTemplateSectionSource(
  section: TemplateSection,
  resolverContext: Pick<
    ContextResolverContext,
    'agentRoot' | 'agentsRoot' | 'agentRootSearchPath' | 'projectRoot'
  >
): string {
  switch (section.type) {
    case 'inline':
      return 'inline content'
    case 'exec':
      return `exec: ${section.command}`
    case 'slot':
      return `slot: ${section.source}`
    case 'service-probe':
      return `service-probe: ${section.services.map((s) => s.name).join(', ')}`
    case 'file': {
      try {
        const resolved =
          section.path.startsWith('agent-root:///') ||
          section.path.startsWith('agents-root:///') ||
          section.path.startsWith('project-root:///')
            ? resolveRootRelativeRef(section.path, {
                agentRoot: resolverContext.agentRoot,
                agentsRoot: resolverContext.agentsRoot,
                agentRootSearchPath: resolverContext.agentRootSearchPath,
                projectRoot: resolverContext.projectRoot,
              })
            : join(resolverContext.agentsRoot, section.path)
        return `${section.path} -> ${resolved}`
      } catch {
        return `file: ${section.path}`
      }
    }
  }
}

function formatWhenPredicate(section: TemplateSection): string | undefined {
  if (!section.when) {
    return undefined
  }

  const parts: string[] = []
  if (section.when.runMode) {
    parts.push(`runMode=${section.when.runMode}`)
  }
  if (section.when.exists) {
    parts.push(`exists=${section.when.exists}`)
  }

  return parts.length > 0 ? parts.join(', ') : undefined
}

export async function analyzeTemplateSections(input: {
  template: ContextTemplate
  resolverContext: ContextResolverContext
  zone: 'prompt' | 'reminder'
}): Promise<SectionReport[]> {
  const sections =
    input.zone === 'prompt' ? input.template.promptSections : input.template.reminderSections

  return Promise.all(
    sections.map(async (section) => {
      const singleTemplate: ContextTemplate = {
        schemaVersion: input.template.schemaVersion,
        mode: input.template.mode,
        promptSections: input.zone === 'prompt' ? [section] : [],
        reminderSections: input.zone === 'reminder' ? [section] : [],
      }

      const when = formatWhenPredicate(section)
      const base: SectionReport = {
        zone: input.zone,
        name: section.name,
        source: describeTemplateSectionSource(section, input.resolverContext),
        chars: 0,
        bytes: 0,
        included: false,
        ...(when ? { when } : {}),
      }

      try {
        const resolved = await resolveContextTemplateDetailed(
          singleTemplate,
          input.resolverContext,
          {
            includePrompt: input.zone === 'prompt',
            includeReminder: input.zone === 'reminder',
          }
        )
        const content = input.zone === 'prompt' ? resolved.prompt?.content : resolved.reminder

        return {
          ...base,
          chars: charCount(content),
          bytes: byteCount(content),
          included: typeof content === 'string' && content.length > 0,
        }
      } catch (error) {
        return {
          ...base,
          error: errorMessage(error),
        }
      }
    })
  )
}

/**
 * Classification of a candidate path in the agent's runtime layout.
 *
 *   editable         — durable source file the agent may modify to change
 *                      future launches (SOUL.md, agent-profile.toml, ...).
 *   shared-editable  — editable but affects other agents too (AGENT_MOTD.md,
 *                      shared context-template.toml). Warn before editing.
 *   derived          — materialized output from a build step; editing is
 *                      pointless (bundle plugins, system-prompt.md).
 *   ephemeral        — runtime artifact that will be regenerated next launch
 *                      (launch file, spool dir).
 */
export type PathKind = 'editable' | 'shared-editable' | 'derived' | 'ephemeral'

export interface PathEntry {
  name: string
  path: string
  exists: boolean
  kind: PathKind
  description: string
}

/**
 * Enumerate every interesting path in the agent's runtime layout, classified
 * by whether editing it is meaningful.
 */
export function enumeratePaths(ctx: SelfContext): PathEntry[] {
  const entries: PathEntry[] = []

  const add = (name: string, path: string | null, kind: PathKind, description: string): void => {
    if (!path) return
    entries.push({ name, path, exists: existsSync(path), kind, description })
  }

  // Editable: agent-local sources
  if (ctx.agentRoot) {
    add('soul', join(ctx.agentRoot, 'SOUL.md'), 'editable', 'Agent identity — system prompt')
    add(
      'profile',
      join(ctx.agentRoot, 'agent-profile.toml'),
      'editable',
      'Runtime config — model, spaces, priming, harness defaults'
    )
    add(
      'context-template',
      join(ctx.agentRoot, 'context-template.toml'),
      'editable',
      'Agent-local override for prompt/reminder assembly'
    )
    add(
      'heartbeat',
      join(ctx.agentRoot, 'HEARTBEAT.md'),
      'editable',
      'Instructions appended when runMode=heartbeat'
    )
    add('skills-dir', join(ctx.agentRoot, 'skills'), 'editable', 'Agent-authored skill files')
  }

  // Shared-editable: affects all agents
  add(
    'shared-motd',
    join(ctx.agentsRoot, 'AGENT_MOTD.md'),
    'shared-editable',
    'Platform preamble prepended to every agent — affects all agents'
  )
  add(
    'shared-template',
    join(ctx.agentsRoot, 'context-template.toml'),
    'shared-editable',
    'Default prompt/reminder assembly template — affects agents without a local override'
  )
  add(
    'shared-conventions',
    join(ctx.agentsRoot, 'conventions.md'),
    'shared-editable',
    'Shared coding standards (referenced, not auto-injected)'
  )

  // Derived: bundle materialized outputs
  if (ctx.bundleRoot) {
    add('bundle-root', ctx.bundleRoot, 'derived', 'Materialized harness bundle root')
    add(
      'bundle-system-prompt',
      join(ctx.bundleRoot, 'system-prompt.md'),
      'derived',
      'Final assembled system prompt (replace mode only)'
    )
    add(
      'bundle-reminder',
      join(ctx.bundleRoot, 'session-reminder.md'),
      'derived',
      'Rendered session reminder sections'
    )
    add(
      'bundle-settings',
      join(ctx.bundleRoot, 'settings.json'),
      'derived',
      'Merged harness settings'
    )
    add('bundle-mcp', join(ctx.bundleRoot, 'mcp.json'), 'derived', 'Merged MCP server config')
    add(
      'bundle-statusline',
      join(ctx.bundleRoot, 'statusline.sh'),
      'derived',
      'Harness status line script'
    )
    add('bundle-plugins', join(ctx.bundleRoot, 'plugins'), 'derived', 'Ordered plugin bundles')
  }

  // Ephemeral: runtime state
  add('launch-file', ctx.launchFilePath, 'ephemeral', 'JSON artifact of this launch (argv, env)')
  if (ctx.launch?.spoolDir) {
    add('spool-dir', ctx.launch.spoolDir, 'ephemeral', 'Callback spool for offline runtime events')
  }

  return entries
}

/**
 * Character count of a string; null-safe.
 */
export function charCount(value: string | null | undefined): number {
  return typeof value === 'string' ? value.length : 0
}

/**
 * Byte count (UTF-8) of a string; null-safe.
 */
export function byteCount(value: string | null | undefined): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf-8') : 0
}
