/**
 * ClaudeAdapter - Harness adapter for Claude Code
 *
 * Implements the HarnessAdapter interface for Claude Code, wrapping
 * existing functionality from spaces-claude and spaces-materializer.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  ComposeTargetInput,
  ComposeTargetOptions,
  ComposeTargetResult,
  ComposedSettings,
  ComposedTargetBundle,
  HarnessAdapter,
  HarnessDetection,
  HarnessModelInfo,
  HarnessRunOptions,
  HarnessValidationResult,
  LockWarning,
  MaterializeSpaceInput,
  MaterializeSpaceOptions,
  MaterializeSpaceResult,
  ProjectManifest,
} from 'spaces-config'
import {
  ALIAS_FABLE,
  ALIAS_HAIKU,
  ALIAS_OPUS,
  ALIAS_OPUS_1M,
  ALIAS_SONNET,
  CLAUDE_FABLE_5,
  CLAUDE_HAIKU_4_5,
  CLAUDE_OPUS_4_6,
  CLAUDE_OPUS_4_6_1M,
  CLAUDE_SONNET_4_5,
  DEFAULT_CLAUDE_CODE_MODEL,
  copyDir,
  getEffectiveClaudeOptions,
  linkOrCopy,
} from 'spaces-config'
import {
  PERMISSIONS_TOML_FILENAME,
  type SettingsInput,
  composeMcpFromSpaces,
  composeSettingsFromSpaces,
  ensureHooksExecutable,
  hooksTomlExists,
  linkComponents,
  linkInstructionsFile,
  permissionsTomlExists,
  readHooksToml,
  readPermissionsToml,
  toClaudePermissions,
  toClaudeSettingsPermissions,
  validateHooks,
  writeClaudeHooksJson,
  writePluginJson,
} from 'spaces-config'
import { pathMarker } from 'spaces-config/path-markers'
import { buildClaudeArgs, detectClaude } from '../claude/index.js'
import { ensureClaudeWorkspaceTrust } from '../claude/workspace-trust.js'

/** Path to the bundled statusline script asset */
const STATUSLINE_ASSET_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../assets/statusline.sh'
)

/**
 * Idle timeout applied to AskUserQuestion dialogs. Claude Code no longer
 * auto-continues these by default; this opts agents back into a bounded wait so
 * a headless run does not block forever on an unanswered dialog. Must be one of
 * Claude Code's enum values; an unrecognized value is silently ignored.
 */
const ASK_USER_QUESTION_TIMEOUT = '60s'

export interface ClaudeAdapterOptions {
  statuslineSource?:
    | {
        path: string
        /** Required for an immutable release; omitted for package-relative compatibility. */
        required?: boolean | undefined
        /** When present, the bytes must match before materialization. */
        sha256?: string | undefined
      }
    | undefined
}
/**
 * ClaudeAdapter implements the HarnessAdapter interface for Claude Code.
 *
 * This adapter wraps existing Claude-specific functionality:
 * - Detection: uses spaces-claude/detect
 * - Materialization: uses spaces-materializer
 * - Invocation: uses spaces-claude/invoke
 */
export class ClaudeAdapter implements HarnessAdapter {
  readonly id: string = 'claude'
  readonly name: string = 'Claude Code'

  constructor(private readonly options: ClaudeAdapterOptions = {}) {}

  readonly models: HarnessModelInfo[] = [
    { id: CLAUDE_FABLE_5, name: 'Claude Fable 5', identityKind: 'full' },
    {
      id: ALIAS_FABLE,
      name: 'Fable (alias)',
      identityKind: 'alias',
      canonicalId: CLAUDE_FABLE_5,
    },
    { id: CLAUDE_OPUS_4_6, name: 'Claude Opus 4.6 (200K)', identityKind: 'full' },
    { id: CLAUDE_OPUS_4_6_1M, name: 'Claude Opus 4.6 (1M context)', identityKind: 'full' },
    { id: CLAUDE_SONNET_4_5, name: 'Claude Sonnet 4.5', identityKind: 'full' },
    { id: CLAUDE_HAIKU_4_5, name: 'Claude Haiku 4.5', identityKind: 'full' },
    {
      id: ALIAS_OPUS,
      name: 'Opus (alias, 200K)',
      identityKind: 'alias',
      canonicalId: CLAUDE_OPUS_4_6,
    },
    {
      id: ALIAS_OPUS_1M,
      name: 'Opus (alias, 1M context)',
      default: true,
      identityKind: 'alias',
      canonicalId: CLAUDE_OPUS_4_6_1M,
    },
    {
      id: ALIAS_SONNET,
      name: 'Sonnet (alias)',
      identityKind: 'alias',
      canonicalId: CLAUDE_SONNET_4_5,
    },
    {
      id: ALIAS_HAIKU,
      name: 'Haiku (alias)',
      identityKind: 'alias',
      canonicalId: CLAUDE_HAIKU_4_5,
    },
  ]

  /**
   * Detect if Claude is available on the system.
   */
  async detect(): Promise<HarnessDetection> {
    try {
      const info = await detectClaude()
      return {
        available: true,
        version: info.version,
        path: info.path,
        capabilities: [
          'multiPlugin',
          'settingsFlag',
          ...(info.supportsMcpConfig ? ['mcpConfig'] : []),
          ...(info.supportsPluginDir ? ['pluginDir'] : []),
        ],
      }
    } catch (error) {
      pathMarker('harness.detect', 'claude:unavailable')
      return {
        available: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Validate that a space is compatible with Claude.
   *
   * Claude spaces must have valid plugin metadata and can optionally have:
   * - commands/ directory
   * - agents/ directory
   * - skills/ directory
   * - hooks/ directory with hooks.json
   * - mcp/ directory with MCP server configs
   */
  validateSpace(input: MaterializeSpaceInput): HarnessValidationResult {
    const errors: string[] = []
    const warnings: string[] = []

    // Validate plugin name
    const pluginName = input.manifest.plugin?.name ?? input.manifest.id
    if (!pluginName) {
      errors.push('Space must have an id or plugin.name')
    } else if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(pluginName)) {
      warnings.push(`Plugin name '${pluginName}' should be kebab-case`)
    }

    // Claude-specific validations could be added here
    // For now, most validation happens during materialization

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    }
  }

  /**
   * Materialize a single space into a Claude plugin directory.
   *
   * This wraps the existing materialization logic from spaces-materializer.
   */
  async materializeSpace(
    input: MaterializeSpaceInput,
    cacheDir: string,
    options: MaterializeSpaceOptions
  ): Promise<MaterializeSpaceResult> {
    const warnings: string[] = []
    const files: string[] = []
    // Use copy instead of hardlinks when useHardlinks=false (dev mode)
    // This protects source files from being modified by generated artifacts
    const linkOptions = { forceCopy: options.useHardlinks === false }

    try {
      // Clean any partial previous attempt
      if (options.force) {
        await rm(cacheDir, { recursive: true, force: true })
      }
      await mkdir(cacheDir, { recursive: true })

      // Write plugin.json
      await writePluginJson(input.manifest, cacheDir)
      files.push('.claude-plugin/plugin.json')

      // Link components from snapshot
      const linked = await linkComponents(input.snapshotPath, cacheDir, linkOptions)
      files.push(...linked)

      // Link instructions file (AGENT.md → CLAUDE.md or CLAUDE.md → CLAUDE.md)
      const instructionsResult = await linkInstructionsFile(
        input.snapshotPath,
        cacheDir,
        'claude',
        linkOptions
      )
      if (instructionsResult.linked && instructionsResult.destFile) {
        files.push(instructionsResult.destFile)
      }

      // Copy permissions.toml if present (for composition to read later)
      if (await permissionsTomlExists(input.snapshotPath)) {
        const srcPerms = join(input.snapshotPath, PERMISSIONS_TOML_FILENAME)
        const destPerms = join(cacheDir, PERMISSIONS_TOML_FILENAME)
        if (linkOptions.forceCopy) {
          await copyFile(srcPerms, destPerms)
        } else {
          await linkOrCopy(srcPerms, destPerms)
        }
        files.push(PERMISSIONS_TOML_FILENAME)
      }

      // Generate hooks.json from hooks.toml if present
      // hooks.toml is the canonical harness-agnostic format
      const hooksDir = join(cacheDir, 'hooks')
      if (await hooksTomlExists(hooksDir)) {
        const hooksToml = await readHooksToml(hooksDir)
        if (hooksToml && hooksToml.hook.length > 0) {
          await writeClaudeHooksJson(hooksToml.hook, hooksDir)
          // Note: hooks.json may already be in files from linkComponents
          // but writing it again is fine - it will be the generated version
        }
      }

      // Validate and fix hooks
      const hookResult = await validateHooks(cacheDir)
      warnings.push(...hookResult.warnings)
      if (!hookResult.valid) {
        warnings.push(...hookResult.errors)
      }
      await ensureHooksExecutable(cacheDir)

      return {
        artifactPath: cacheDir,
        files,
        warnings,
      }
    } catch (err) {
      // Clean up on failure
      await rm(cacheDir, { recursive: true, force: true }).catch(() => {})
      throw err
    }
  }

  /**
   * Compose a target bundle from ordered space artifacts.
   *
   * This assembles materialized plugins into the final target structure:
   * - asp_modules/<target>/plugins/<NNN-spaceId>/
   * - asp_modules/<target>/mcp.json
   * - asp_modules/<target>/settings.json
   */
  async composeTarget(
    input: ComposeTargetInput,
    outputDir: string,
    options: ComposeTargetOptions
  ): Promise<ComposeTargetResult> {
    const warnings: LockWarning[] = []

    // Clean output if requested
    if (options.clean) {
      await rm(outputDir, { recursive: true, force: true })
    }

    // Create plugins directory
    const pluginsDir = join(outputDir, 'plugins')
    await mkdir(pluginsDir, { recursive: true })

    // Copy ordered space artifacts with numeric prefixes
    const pluginDirs: string[] = []
    for (let i = 0; i < input.artifacts.length; i++) {
      const artifact = input.artifacts[i]
      if (!artifact) continue

      const prefixed = `${String(i).padStart(3, '0')}-${artifact.spaceId}`
      const destPath = join(pluginsDir, prefixed)

      // Copy the artifact directory to the target (use hardlinks where possible)
      await copyDir(artifact.artifactPath, destPath, { useHardlinks: true })
      pluginDirs.push(destPath)
    }

    // Compose MCP config from all plugins
    let mcpConfigPath: string | undefined
    const mcpOutputPath = join(outputDir, 'mcp.json')
    const spacesForMcp = pluginDirs.map((dir, i) => ({
      spaceId: input.artifacts[i]?.spaceId ?? 'unknown',
      dir,
    }))

    const { config: mcpConfig, warnings: mcpWarnings } = await composeMcpFromSpaces(
      spacesForMcp,
      mcpOutputPath
    )

    for (const w of mcpWarnings) {
      warnings.push({ code: 'W_MCP', message: w })
    }

    if (Object.keys(mcpConfig.mcpServers).length > 0) {
      mcpConfigPath = mcpOutputPath
    }

    // Compose settings from all spaces (including permissions.toml)
    const settingsOutputPath = join(outputDir, 'settings.json')

    // Read permissions.toml from each artifact and merge with space settings
    const settingsInputs: SettingsInput[] = []
    for (let i = 0; i < input.artifacts.length; i++) {
      const artifact = input.artifacts[i]
      if (!artifact) continue

      // Start with space settings from manifest
      const spaceSettings = input.settingsInputs[i] ?? {}
      const mergedSettings = { ...spaceSettings }

      // Read permissions.toml from artifact if it exists
      const permissions = await readPermissionsToml(artifact.artifactPath)

      if (permissions) {
        // Translate permissions to Claude format
        const claudePerms = toClaudePermissions(permissions)
        const settingsPerms = toClaudeSettingsPermissions(claudePerms)

        // Merge with existing permissions
        if (settingsPerms.allow?.length || settingsPerms.deny?.length) {
          if (!mergedSettings.permissions) {
            mergedSettings.permissions = {}
          }

          if (settingsPerms.allow?.length) {
            mergedSettings.permissions.allow = [
              ...(mergedSettings.permissions.allow ?? []),
              ...settingsPerms.allow,
            ]
          }

          if (settingsPerms.deny?.length) {
            mergedSettings.permissions.deny = [
              ...(mergedSettings.permissions.deny ?? []),
              ...settingsPerms.deny,
            ]
          }
        }
      }

      // Only include if there are actual settings
      if (Object.keys(mergedSettings).length > 0) {
        settingsInputs.push({
          spaceId: artifact.spaceId,
          settings: mergedSettings,
        })
      }
    }

    const { settings: composedSettings } = await composeSettingsFromSpaces(
      settingsInputs,
      settingsOutputPath
    )

    // Opt agents into an AskUserQuestion idle timeout so dialogs auto-continue
    // with the default choice instead of blocking a headless run indefinitely.
    composedSettings.askUserQuestionTimeout = ASK_USER_QUESTION_TIMEOUT
    // Render every agent run in the fullscreen (alt-screen) TUI, which owns its
    // own virtualized scrollback. Applied unconditionally so all claude launches
    // — headless, hrc run, and broker-tmux (whose overlay preserves this key) —
    // share one renderer.
    composedSettings.tui = 'fullscreen'
    // Never compact an agent session while it sits idle. Claude Code otherwise
    // summarizes a long conversation before the prompt cache expires, which
    // silently drops context a seat waiting on mail or a dispatch still needs.
    composedSettings.idleCompaction = false
    // Agent launches pass `--setting-sources ''`, so the user-level consent to
    // bypass-permissions mode never reaches them; from Claude Code 2.1.314 the
    // consent modal then blocks birth. Record the consent in the flag settings.
    composedSettings.skipDangerousModePermissionPrompt = true
    // No ghost-text prompt suggestions in the input box and no session recap
    // after time away: both spend model calls and clutter the pane.
    composedSettings.promptSuggestionEnabled = false
    composedSettings.awaySummaryEnabled = false
    await writeFile(settingsOutputPath, JSON.stringify(composedSettings, null, 2))

    // Install statusline script and add to settings (best-effort)
    const statuslineWarning = await installStatusline(
      outputDir,
      options.publishedOutputPath ?? outputDir,
      settingsOutputPath,
      composedSettings,
      this.options.statuslineSource
    )
    if (statuslineWarning) {
      warnings.push({ code: 'W_STATUSLINE', message: statuslineWarning })
    }

    const bundle: ComposedTargetBundle = {
      harnessId: this.id,
      targetName: input.targetName,
      rootDir: outputDir,
      pluginDirs,
      mcpConfigPath,
      settingsPath: settingsOutputPath,
    }

    return { bundle, warnings }
  }

  /**
   * Build CLI arguments for running Claude with a composed target bundle.
   */
  buildRunArgs(bundle: ComposedTargetBundle, options: HarnessRunOptions): string[] {
    const settingSources =
      options.settingSources === null
        ? undefined
        : options.settingSources === undefined
          ? ''
          : options.settingSources

    const promptArgs = buildPromptArgs(options)
    const sessionArgs = buildSessionArgs(options)

    // Name the starting permission mode explicitly for yolo targets instead of
    // letting `--dangerously-skip-permissions` be the only thing that selects
    // it. Agent launches pass `--setting-sources ''` and a generated settings
    // file with no permissions block, so the flag is the sole assertion of the
    // mode; whenever it fails to activate, nothing else names one and the run
    // falls through to Claude Code's built-in starting default (now `auto`,
    // which gates Bash on the auto-mode classifier). `--permission-mode` sits
    // at the top of the documented starting-mode precedence and does not
    // depend on the interactive danger-acceptance record. An explicit
    // permission_mode from the target manifest still wins.
    const permissionMode =
      options.permissionMode ?? (options.yolo ? 'bypassPermissions' : undefined)

    // Insert '--' before a bare positional prompt to prevent boolean flags
    // (e.g. --remote-control) from consuming it as their value.
    const needsSeparator = promptArgs.length === 1 && promptArgs[0] !== '-p'
    const toolFree = options.toolPolicy === 'none'
    const extraArgs = [
      ...(toolFree
        ? ['--tools', '', '--strict-mcp-config', '--no-chrome', '--disable-slash-commands']
        : ['--chrome']),
      ...(options.yolo ? ['--dangerously-skip-permissions'] : []),
      ...(options.remoteControl ? buildRemoteControlArgs(bundle, options) : []),
      ...(options.modelReasoningEffort ? ['--effort', options.modelReasoningEffort] : []),
      ...(options.extraArgs ?? []),
      ...sessionArgs,
      ...(needsSeparator ? ['--'] : []),
      ...promptArgs,
    ]

    // Delegate to the existing buildClaudeArgs function
    return buildClaudeArgs({
      // Keep plugin hooks. Strict MCP mode excludes their servers.
      pluginDirs: bundle.pluginDirs,
      mcpConfig: toolFree ? undefined : bundle.mcpConfigPath,
      settings: options.settings ?? bundle.settingsPath,
      permissionMode,
      disallowedTools: [
        ...(options.disallowedTools ?? []),
        // Also remove tools introduced outside the initial built-in list.
        ...(toolFree ? ['*'] : []),
        ...(options.askUserQuestion === true ? [] : ['AskUserQuestion']),
      ],
      settingSources,
      debug: options.debug,
      model: options.model ?? DEFAULT_CLAUDE_CODE_MODEL,
      systemPrompt: options.systemPromptMode === 'append' ? undefined : options.systemPrompt,
      appendSystemPrompt: options.systemPromptMode === 'append' ? options.systemPrompt : undefined,
      args: extraArgs,
    })
  }

  /**
   * Get the output directory path for a Claude target bundle.
   *
   * Returns: asp_modules/<targetName>/<harnessId>
   */
  getTargetOutputPath(aspModulesDir: string, targetName: string): string {
    return join(aspModulesDir, targetName, this.id)
  }

  async loadTargetBundle(outputDir: string, targetName: string): Promise<ComposedTargetBundle> {
    const pluginsPath = join(outputDir, 'plugins')
    const entries = await readdir(pluginsPath, { withFileTypes: true })

    const pluginDirs: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        pluginDirs.push(join(pluginsPath, entry.name))
      }
    }
    pluginDirs.sort()

    const mcpPath = join(outputDir, 'mcp.json')
    let mcpConfigPath: string | undefined
    try {
      const mcpStats = await stat(mcpPath)
      if (mcpStats.size > 2) {
        mcpConfigPath = mcpPath
      }
    } catch {
      // MCP config is optional
    }

    const settingsPath = join(outputDir, 'settings.json')

    return {
      harnessId: this.id,
      targetName,
      rootDir: outputDir,
      pluginDirs,
      mcpConfigPath,
      settingsPath,
    }
  }

  getRunEnv(bundle: ComposedTargetBundle, options: HarnessRunOptions): Record<string, string> {
    const env: Record<string, string> = { ASP_PLUGIN_ROOT: bundle.rootDir }
    if (options.prompt) {
      env['ASP_PRIMING_PROMPT'] = options.prompt
    }
    return env
  }

  getDefaultRunOptions(manifest: ProjectManifest, targetName: string): Partial<HarnessRunOptions> {
    const claudeOptions = getEffectiveClaudeOptions(manifest, targetName)
    const target = manifest.targets[targetName]

    return {
      model: claudeOptions.model,
      permissionMode: claudeOptions.permission_mode,
      extraArgs: claudeOptions.args,
      prompt: target?.priming,
      yolo: target?.provisioning?.yolo ?? false,
      remoteControl: target?.provisioning?.remote ?? false,
      askUserQuestion: claudeOptions.ask_user_question,
    }
  }

  /**
   * Seed Claude Code's user-level workspace-trust store for the launch cwd.
   * Since Claude Code 2.1.232 nested git repositories no longer inherit trust
   * from a parent directory, and an interactive launch into an untrusted repo
   * blocks on the trust prompt before executing the priming prompt.
   */
  async prepareWorkspace(cwd: string | undefined): Promise<string[]> {
    if (!cwd) return []
    const result = await ensureClaudeWorkspaceTrust(cwd)
    return result.warnings
  }
}

/**
 * Install the bundled statusline script into the target and patch the composed
 * settings to invoke it. Best-effort: returns a warning message if the asset
 * cannot be installed (e.g. missing in a trimmed package) rather than failing
 * composition; returns undefined on success.
 */
async function installStatusline(
  outputDir: string,
  commandOutputDir: string,
  settingsOutputPath: string,
  composedSettings: ComposedSettings,
  source?: ClaudeAdapterOptions['statuslineSource']
): Promise<string | undefined> {
  const statuslineDestPath = join(outputDir, 'statusline.sh')
  const statuslineCommandPath = join(commandOutputDir, 'statusline.sh')
  try {
    const statuslineSrc = await readFile(source?.path ?? STATUSLINE_ASSET_PATH)
    if (source?.sha256 !== undefined) {
      const observed = createHash('sha256').update(statuslineSrc).digest('hex')
      if (observed !== source.sha256) {
        throw new Error(
          `statusline asset digest mismatch: expected ${source.sha256}, got ${observed}`
        )
      }
    }
    await writeFile(statuslineDestPath, statuslineSrc)
    await chmod(statuslineDestPath, 0o755)

    // Patch settings.json with statusLine configuration
    composedSettings.statusLine = {
      type: 'command',
      command:
        process.platform === 'win32'
          ? [
              process.env['CLAUDE_CODE_GIT_BASH_PATH'] ||
                join(process.env['ProgramFiles'] || 'C:/Program Files', 'Git/bin/bash.exe'),
              statuslineCommandPath,
            ]
              .map((path) => `'${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`)
              .join(' ')
          : `bash ${statuslineCommandPath}`,
    }
    await writeFile(settingsOutputPath, JSON.stringify(composedSettings, null, 2))
    return undefined
  } catch (error) {
    if (source?.required === true) throw error
    // Statusline is best-effort - don't fail composition if asset is missing,
    // but surface the failure as an observable warning.
    const reason = error instanceof Error ? error.message : String(error)
    return `Statusline install skipped (best-effort): ${reason}`
  }
}

/**
 * Build the positional/`-p` prompt arguments for a run.
 */
function buildPromptArgs(options: HarnessRunOptions): string[] {
  if (!options.prompt) return []
  return options.interactive === false ? ['-p', options.prompt] : [options.prompt]
}

/**
 * Build the session-identity arguments for a run.
 *
 * Fresh launches create a Claude session id; persisted continuations resume
 * separately so a first-turn `--session-id` never collides with a later
 * `--resume`.
 */
function buildSessionArgs(options: HarnessRunOptions): string[] {
  if (options.continuationKey) {
    // A string continuation key resumes that session; `true` opens the picker.
    return typeof options.continuationKey === 'string'
      ? ['--resume', options.continuationKey]
      : ['--resume']
  }
  return ['--session-id', randomUUID()]
}

/**
 * Build the remote-control arguments (session name derivation + flags) for a run.
 */
const REMOTE_CONTROL_SESSION_SUFFIX_LENGTH = 4
const REMOTE_CONTROL_SESSION_SUFFIX_CARDINALITY = 36 ** REMOTE_CONTROL_SESSION_SUFFIX_LENGTH

function buildRemoteControlSessionSuffix(): string {
  const value = randomBytes(4).readUInt32BE(0) % REMOTE_CONTROL_SESSION_SUFFIX_CARDINALITY
  return value.toString(36).padStart(REMOTE_CONTROL_SESSION_SUFFIX_LENGTH, '0')
}

function buildRemoteControlArgs(
  bundle: ComposedTargetBundle,
  options: HarnessRunOptions
): string[] {
  // Prefer the canonical project id from the handle/scopeRef for the project
  // segment; fall back to the cwd basename only when no projectId is threaded.
  // Headless dispatch can resolve a runtime cwd of the agent root (no
  // projectRoot), which would otherwise mislabel the session as
  // `<agent>-<agent>-<task>` instead of `<agent>-<project>-<task>`.
  const projectSegment =
    options.projectId ?? basename(options.projectPath ?? options.cwd ?? process.cwd())
  const nameParts = [bundle.targetName, projectSegment, options.taskId].filter(
    (part): part is string => part !== undefined && part.length > 0
  )
  const autoName = nameParts.join('-')
  const suffixedAutoName = `${autoName}-${buildRemoteControlSessionSuffix()}`
  const name = options.sessionNamePrefix
    ? `${options.sessionNamePrefix}-${suffixedAutoName}`
    : suffixedAutoName
  return ['--remote-control', '--remote-control-session-name-prefix', name, '--name', name]
}

/**
 * Singleton instance of ClaudeAdapter
 */
export const claudeAdapter = new ClaudeAdapter()
