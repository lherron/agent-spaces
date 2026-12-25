import { createHash, randomUUID } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'

import {
  type ComposedTargetBundle,
  type HarnessAdapter,
  type HarnessRunOptions,
  PathResolver,
  copyDir,
  getAspHome,
  getProjectAgentScopePath,
  sanitizeProjectAgentScopeSegment,
  withLock,
} from 'spaces-config'
import { pathMarker } from 'spaces-config/path-markers'
import {
  CODEX_INTERACTIVE_HOOK_EVENTS,
  CODEX_SPACE_HOOKS_FILE,
  applyPraesidiumContextToCodexHome,
  buildHrcCodexHooksConfig,
  mergeCodexHooksConfigs,
  readPraesidiumContextBlock,
  renderPraesidiumContextBlock,
  trustCodexHooksInConfigToml,
} from 'spaces-harness-codex'
import { createCanonicalHasher } from 'spaces-runtime-contracts'

import { moveDirWithCopyFallback, pathExists } from './run/util.js'

function isWithinPath(path: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(path))
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/')
}

/** Hex length of the truncated sha256 used to key an ad-hoc codex runtime home. */
const CODEX_RUNTIME_KEY_LENGTH = 24

function computeCodexRuntimeKey(targetName: string, cwd: string): string {
  return createHash('sha256')
    .update(`codex-runtime-v1\0${targetName}\0${resolve(cwd)}`)
    .digest('hex')
    .slice(0, CODEX_RUNTIME_KEY_LENGTH)
}

interface CodexRuntimeMetadata {
  schemaVersion: 1
  harnessId: 'codex'
  mode: 'project' | 'ad-hoc'
  targetName: string
  complete?: true | undefined
  fingerprint?: string | undefined
  projectPath?: string | undefined
  cwd?: string | undefined
}

export function getProjectCodexRuntimeHomePath(
  aspHome: string,
  projectPath: string,
  targetName: string
): string {
  return getProjectAgentScopePath(aspHome, projectPath, targetName)
}

function getLegacyProjectCodexRuntimeHomePath(projectPath: string, targetName: string): string {
  return join(projectPath, 'asp_modules', targetName, 'codex', 'codex.runtime')
}

const CODEX_RUNTIME_METADATA_FILE = '.asp-runtime.json'

/**
 * Codex runtime-home fingerprint material is serialized by the single shared
 * canonical-JSON implementation in spaces-runtime-contracts (codepoint key
 * ordering, undefined fields omitted), not a local serializer.
 */
const canonicalHasher = createCanonicalHasher()

function stableJson(value: unknown): string {
  return canonicalHasher.canonicalize(value)
}

export function computeCodexRuntimeFingerprint(input: {
  templateHome: string
  bundleRoot: string
  targetName: string
  projectPath?: string | undefined
  cwd?: string | undefined
  interactive?: boolean | undefined
  codexHookEvents?: readonly string[] | undefined
  // The exact praesidium-context block written into the home AGENTS.md. Folding
  // it into the fingerprint means a change in the materialized system prompt /
  // session reminder busts the home (rewriting only the managed files + block,
  // never session state) so stale praesidium blocks self-heal. Same content =>
  // same fingerprint => the locked rebuild short-circuits (write-if-changed).
  praesidiumBlock?: string | undefined
  /** Hash of config.toml so composed config changes refresh the stable runtime home. */
  configHash?: string | undefined
}): string {
  return createHash('sha256')
    .update(
      stableJson({
        schemaVersion: 1,
        templateHome: resolve(input.templateHome),
        bundleRoot: resolve(input.bundleRoot),
        targetName: input.targetName,
        projectPath: input.projectPath ? resolve(input.projectPath) : undefined,
        cwd: input.cwd ? resolve(input.cwd) : undefined,
        interactive: input.interactive === true,
        codexHookEvents: input.codexHookEvents,
        praesidiumBlock: input.praesidiumBlock,
        configHash: input.configHash,
      })
    )
    .digest('hex')
}

/**
 * Recompute a stable runtime home's fingerprint from the inputs a compile
 * reported (bundle root, target, cwd, presentation and hook events) and the
 * files it materialized: the template config.toml it hashes and the
 * praesidium-context block in the home's AGENTS.md. The aspd compare runner
 * (T-11932) checks every subject's `.asp-runtime.json` fingerprint against
 * this, the way derivePlanHashes re-derives plan hashes.
 */
export async function deriveCodexRuntimeFingerprint(input: {
  runtimeHome: string
  bundleRoot: string
  targetName: string
  cwd: string
  interactive: boolean
  codexHookEvents?: readonly string[] | undefined
}): Promise<string> {
  const templateHome = join(input.bundleRoot, 'codex.home')
  const configHash = await readFile(join(templateHome, 'config.toml'))
    .then((content) => createHash('sha256').update(content).digest('hex'))
    .catch(() => undefined)
  const agents = await readFile(join(input.runtimeHome, 'AGENTS.md'), 'utf-8').catch(() => '')
  const block = readPraesidiumContextBlock(agents)
  return computeCodexRuntimeFingerprint({
    templateHome,
    bundleRoot: input.bundleRoot,
    targetName: input.targetName,
    projectPath: input.cwd,
    cwd: input.cwd,
    interactive: input.interactive,
    codexHookEvents: input.codexHookEvents,
    praesidiumBlock:
      block === undefined ? undefined : renderPraesidiumContextBlock({ systemPrompt: block }),
    configHash,
  })
}

async function codexRuntimeHomeMatches(runtimeHome: string, fingerprint: string): Promise<boolean> {
  try {
    const metadata = JSON.parse(
      await readFile(join(runtimeHome, CODEX_RUNTIME_METADATA_FILE), 'utf-8')
    ) as CodexRuntimeMetadata
    if (metadata.complete !== true || metadata.fingerprint !== fingerprint) {
      return false
    }
    for (const required of ['AGENTS.md', 'config.toml']) {
      if (!(await pathExists(join(runtimeHome, required)))) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

async function writeCodexRuntimeMetadata(
  runtimeHome: string,
  metadata: CodexRuntimeMetadata
): Promise<void> {
  await writeFile(
    join(runtimeHome, CODEX_RUNTIME_METADATA_FILE),
    `${JSON.stringify(metadata, null, 2)}\n`
  )
}

export function resolveCodexRuntimeHomePath(
  bundle: ComposedTargetBundle,
  runOptions: HarnessRunOptions
): string {
  const aspHome = runOptions.aspHome ?? getAspHome()
  const { projectPath } = runOptions

  if (projectPath) {
    const runtimeTargetName = runOptions.codexRuntimeTargetName
    if (runOptions.projectId && runtimeTargetName) {
      return join(
        aspHome,
        'codex-homes',
        `${sanitizeProjectAgentScopeSegment(runOptions.projectId)}_${sanitizeProjectAgentScopeSegment(
          runtimeTargetName
        )}`
      )
    }
    if (runtimeTargetName) {
      return getProjectCodexRuntimeHomePath(aspHome, projectPath, runtimeTargetName)
    }
    const paths = new PathResolver({ aspHome })
    const isProjectBundle =
      bundle.rootDir ===
        paths.projectHarnessOutput(projectPath, bundle.targetName, bundle.harnessId) ||
      isWithinPath(bundle.rootDir, paths.projectHarnessBundleRoot(projectPath, bundle.targetName))
    if (isProjectBundle) {
      return getProjectCodexRuntimeHomePath(aspHome, projectPath, bundle.targetName)
    }
  }

  const cwd = runOptions.cwd ?? projectPath ?? process.cwd()
  const key = computeCodexRuntimeKey(bundle.targetName, cwd)
  return join(aspHome, 'codex-homes', key, 'home')
}

function formatTomlProjectKey(projectPath: string): string {
  return `[projects.${JSON.stringify(projectPath)}]`
}

export function ensureCodexProjectTrust(configToml: string, projectPath: string): string {
  const normalizedProjectPath = resolve(projectPath)
  const projectKey = formatTomlProjectKey(normalizedProjectPath)
  if (configToml.includes(projectKey)) {
    return configToml
  }

  const suffix = configToml.endsWith('\n') ? '' : '\n'
  return `${configToml}${suffix}\n${projectKey}\ntrust_level = "trusted"\n`
}

export async function migrateLegacyProjectCodexRuntimeHome(
  aspHome: string,
  projectPath: string,
  targetName: string
): Promise<string> {
  const runtimeHome = getProjectCodexRuntimeHomePath(aspHome, projectPath, targetName)
  const legacyRuntimeHome = getLegacyProjectCodexRuntimeHomePath(projectPath, targetName)

  if (runtimeHome === legacyRuntimeHome) {
    return runtimeHome
  }

  const runtimeExists = await pathExists(runtimeHome)
  const legacyExists = await pathExists(legacyRuntimeHome)
  if (runtimeExists || !legacyExists) {
    pathMarker('run.legacy-migrate', 'codex-home:noop')
    return runtimeHome
  }

  await moveDirWithCopyFallback(legacyRuntimeHome, runtimeHome, { clearDestFirst: true })
  pathMarker('run.legacy-migrate', 'codex-home:moved')

  return runtimeHome
}

/** Managed single-file entries synced from the codex.home template into the runtime home. */
const MANAGED_FILES = [
  'AGENTS.md',
  'config.toml',
  'hooks.json',
  'mcp.json',
  'manifest.json',
  'auth.json',
  CODEX_SPACE_HOOKS_FILE,
] as const

/** Managed directory entries synced from the codex.home template into the runtime home. */
const MANAGED_DIRS = ['skills', 'prompts', 'space-hooks'] as const

/**
 * Managed directory contents are staged here, outside of the path Codex
 * traverses. `skills` and `prompts` themselves are atomically replaced
 * symlinks to a complete staged tree. This keeps a concurrent reader from
 * observing the old entry-by-entry copy that caused T-08580's EEXIST race.
 */
const MANAGED_DIRECTORY_VERSIONS = '.asp-managed-directory-versions'

/**
 * A version directory is named by this many characters of the fingerprint:
 * Codex shows the resolved path in its skill catalog and the model retypes it,
 * so it stays short. `.asp-runtime.json` keeps the whole fingerprint.
 */
const VERSION_KEY_LENGTH = 12

// An immutable template can predate login. Check the live target even on a cache hit.
async function linkWindowsAuth(runtimeHome: string): Promise<void> {
  const target = join(homedir(), '.codex', 'auth.json')
  if (!(await pathExists(target))) return
  const destPath = join(runtimeHome, 'auth.json')
  if ((await readlink(destPath).catch(() => undefined)) === target) return
  const pending = `${destPath}.${randomUUID()}.pending`
  try {
    await symlink(target, pending, 'file')
    await rename(pending, destPath)
  } catch (error) {
    throw new Error(`Cannot link Codex auth.json. Check Windows Developer Mode. ${String(error)}`)
  } finally {
    await rm(pending, { force: true })
  }
}

async function syncManagedFile(
  templateHome: string,
  runtimeHome: string,
  relativePath: string
): Promise<void> {
  const srcPath = join(templateHome, relativePath)
  const destPath = join(runtimeHome, relativePath)

  if (!(await pathExists(srcPath))) {
    await rm(destPath, { recursive: true, force: true })
    return
  }

  const srcStat = await lstat(srcPath)
  await rm(destPath, { recursive: true, force: true })

  if (srcStat.isSymbolicLink()) {
    const target = await readlink(srcPath)
    await symlink(target, destPath)
    return
  }

  await copyFile(srcPath, destPath)
}

async function syncManagedDir(
  templateHome: string,
  runtimeHome: string,
  relativePath: string,
  versionKey: string
): Promise<void> {
  const srcPath = join(templateHome, relativePath)
  const destPath = join(runtimeHome, relativePath)

  if (!(await pathExists(srcPath))) {
    if (process.platform === 'win32' && (await pathExists(destPath)))
      throw new Error('Cannot remove a live Codex junction with Bun aspd. Use raspd.')
    await rm(destPath, { recursive: true, force: true })
    return
  }

  const versionsDir = join(runtimeHome, MANAGED_DIRECTORY_VERSIONS, relativePath)
  const versionPath = join(versionsDir, versionKey)
  const stagingPath = join(versionsDir, `.${versionKey}.${randomUUID()}.staging`)
  const pendingLink = join(runtimeHome, `.${relativePath}.${randomUUID()}.pending`)

  await mkdir(versionsDir, { recursive: true })
  try {
    // A complete version is immutable after publication. This can be shared by
    // callers that prepare the same runtime home and fingerprint concurrently.
    if (!(await pathExists(versionPath))) {
      await mkdir(stagingPath)
      await copyDir(srcPath, stagingPath, { useHardlinks: false })
      try {
        await rename(stagingPath, versionPath)
      } catch (error) {
        // EEXIST here is only acceptable when another writer has already
        // published the exact immutable version. It is not ignored: any other
        // error, or a missing winner, remains a preparation failure.
        if (!(isAlreadyPublished(error) && (await pathExists(versionPath)))) throw error
      }
    }

    if (process.platform === 'win32') {
      // Win32 rename cannot replace an existing junction. Never unlink a live directory.
      const current = await readlink(destPath).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (typeof current === 'string' && current === versionPath) return
      if (current) throw new Error('Cannot switch a live Codex junction with Bun aspd. Use raspd.')
      await symlink(versionPath, pendingLink, 'junction')
      await rename(pendingLink, destPath)
      return
    }
    await symlink(relative(runtimeHome, versionPath), pendingLink)
    await replaceManagedDirectoryLink(destPath, pendingLink, versionsDir, relativePath)
  } finally {
    await rm(stagingPath, { recursive: true, force: true })
    await rm(pendingLink, { force: true, recursive: process.platform === 'win32' })
  }
}

function isAlreadyPublished(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}

async function replaceManagedDirectoryLink(
  destPath: string,
  pendingLink: string,
  versionsDir: string,
  relativePath: string
): Promise<void> {
  try {
    const destination = await lstat(destPath)
    if (destination.isSymbolicLink()) {
      // POSIX rename replaces a symlink atomically, so readers get either a
      // complete old version or a complete new version, never copied entries.
      await rename(pendingLink, destPath)
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      await rename(pendingLink, destPath)
      return
    }
    throw error
  }

  // One migration is needed for homes written by older releases, where the
  // managed path is a real directory. Keep that complete legacy tree rather
  // than deleting it beneath a live Codex child; all later publications use
  // the atomic symlink replacement above.
  const legacyPath = join(versionsDir, `.legacy-${relativePath}-${randomUUID()}`)
  await rename(destPath, legacyPath)
  await rename(pendingLink, destPath)
}

export async function prepareCodexRuntimeHome(
  bundle: ComposedTargetBundle,
  runOptions: HarnessRunOptions,
  observeBlock?: (bytes: number) => void
): Promise<string> {
  const templateHome = bundle.codex?.homeTemplatePath ?? join(bundle.rootDir, 'codex.home')
  const runtimeHome = resolveCodexRuntimeHomePath(bundle, runOptions)
  const projectPath = runOptions.cwd ?? runOptions.projectPath
  // The materialized system prompt + session reminder are delivered to codex via
  // the home AGENTS.md (codex reads it as user_instructions on both interactive
  // and exec routes), NOT by prefixing them onto the visible launch message
  // (T-03939). Render the exact block now so the same bytes are both hashed into
  // the fingerprint and written under the lock below.
  const praesidiumBlock = renderPraesidiumContextBlock({
    systemPrompt: runOptions.systemPrompt,
    reminderContent: runOptions.reminderContent,
  })
  if (praesidiumBlock !== undefined) observeBlock?.(Buffer.byteLength(praesidiumBlock))
  const templateConfigPath = join(templateHome, 'config.toml')
  const configHash = await readFile(templateConfigPath)
    .then((content) => createHash('sha256').update(content).digest('hex'))
    .catch(() => undefined)
  const fingerprint = computeCodexRuntimeFingerprint({
    templateHome,
    bundleRoot: bundle.rootDir,
    targetName: runOptions.codexRuntimeTargetName ?? bundle.targetName,
    projectPath,
    cwd: runOptions.cwd,
    interactive: runOptions.interactive,
    codexHookEvents: runOptions.codexHookEvents,
    praesidiumBlock,
    configHash,
  })
  await mkdir(runtimeHome, { recursive: true })

  await withLock(
    join(runtimeHome, '.asp-runtime.lock'),
    async () => {
      if (process.platform === 'win32') await linkWindowsAuth(runtimeHome)
      if (await codexRuntimeHomeMatches(runtimeHome, fingerprint)) {
        pathMarker('materialize.codex-home', 'reused')
        return
      }

      for (const relativePath of MANAGED_FILES) {
        if (process.platform === 'win32' && relativePath === 'auth.json') continue
        await syncManagedFile(templateHome, runtimeHome, relativePath)
      }
      for (const relativePath of MANAGED_DIRS) {
        await syncManagedDir(
          templateHome,
          runtimeHome,
          relativePath,
          fingerprint.slice(0, VERSION_KEY_LENGTH)
        )
      }

      const configPath = join(runtimeHome, 'config.toml')
      const hooksPath = join(runtimeHome, 'hooks.json')
      if (runOptions.interactive === true) {
        // Space hooks (T-10389) ride beside the interactive HRC capture set.
        const spaceHooksPath = join(runtimeHome, CODEX_SPACE_HOOKS_FILE)
        const spaceHooks = (await pathExists(spaceHooksPath))
          ? (JSON.parse(await readFile(spaceHooksPath, 'utf-8')) as Record<string, unknown>)
          : { hooks: {} }
        const hooksConfig = mergeCodexHooksConfigs(
          buildHrcCodexHooksConfig(runOptions.codexHookEvents ?? CODEX_INTERACTIVE_HOOK_EVENTS),
          spaceHooks
        )
        await writeFile(hooksPath, `${JSON.stringify(hooksConfig, null, 2)}\n`)
      }
      if (await pathExists(configPath)) {
        let configToml = await readFile(configPath, 'utf-8')
        if (await pathExists(hooksPath)) {
          const hooksJson = await readFile(hooksPath, 'utf-8')
          configToml = trustCodexHooksInConfigToml(configToml, hooksPath, hooksJson, {
            replaceHooksPaths: [join(templateHome, 'hooks.json')],
          })
        }
        if (projectPath) {
          configToml = ensureCodexProjectTrust(configToml, projectPath)
        }
        await writeFile(configPath, configToml)
      }

      // Inject the praesidium-context block into the freshly-synced AGENTS.md.
      // syncManagedFile above replaced AGENTS.md with the pristine template
      // (space instruction blocks, no praesidium block), so this strips nothing
      // and appends exactly one block — healing any stale duplicate that an
      // older home build may have left behind.
      await applyPraesidiumContextToCodexHome(runtimeHome, {
        systemPrompt: runOptions.systemPrompt,
        reminderContent: runOptions.reminderContent,
      })

      const metadata: CodexRuntimeMetadata = projectPath
        ? {
            schemaVersion: 1,
            harnessId: 'codex',
            mode: 'project',
            targetName: runOptions.codexRuntimeTargetName ?? bundle.targetName,
            complete: true,
            fingerprint,
            projectPath: resolve(projectPath),
          }
        : {
            schemaVersion: 1,
            harnessId: 'codex',
            mode: 'ad-hoc',
            targetName: bundle.targetName,
            complete: true,
            fingerprint,
            cwd: resolve(runOptions.cwd ?? process.cwd()),
          }
      await writeCodexRuntimeMetadata(runtimeHome, metadata)
      pathMarker('materialize.codex-home', `rewritten:${metadata.mode}`)
    },
    { stale: 60_000, retries: 600 }
  )

  return runtimeHome
}

export async function prepareRunOptions(
  adapter: HarnessAdapter,
  bundle: ComposedTargetBundle,
  runOptions: HarnessRunOptions
): Promise<HarnessRunOptions> {
  if (adapter.id !== 'codex') {
    return runOptions
  }

  const codexHomeDir = await prepareCodexRuntimeHome(bundle, runOptions)
  return { ...runOptions, codexHomeDir }
}
