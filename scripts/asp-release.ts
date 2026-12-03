#!/usr/bin/env bun

import { createHash, randomBytes } from 'node:crypto'
import {
  constants,
  accessSync,
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { OFFLINE_EVIDENCE_CAPABILITY } from 'spaces-harness-broker-protocol'
import {
  FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY,
  RASPD_SOLE_CAPABILITY,
} from './aspd-service/release-compatibility.ts'
import { pruneReleases } from './aspd-service/release-retention.ts'

import {
  RUST_CLAUDE_DRIVER,
  RUST_CLAUDE_TMUX_DRIVER,
  RUST_CODEX_ALTERNATIVE,
  RUST_CODEX_DRIVER,
  RUST_WORKER_ALTERNATIVES,
  isRustWorkerDriver,
  matchesRustWorkerAlternative,
} from '../harness/aspc-facade/src/worker-policy.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const RUST_CLAUDE_DRIVERS: ReadonlySet<string> = new Set([
  RUST_CLAUDE_DRIVER,
  RUST_CLAUDE_TMUX_DRIVER,
])
const RELEASE_SCHEMA = 'asp-standalone-release/v1' as const
const require = createRequire(import.meta.url)

/**
 * Photon 0.3.4 uses this exact CommonJS loader. Bun otherwise bakes its
 * build-host __dirname into a compiled executable, which is neither hermetic
 * nor compatible with the sibling asset layout used by our immutable release.
 */
const PHOTON_NODE_PACKAGE = '@silvia-odwyer/photon-node'
const PHOTON_NODE_VERSION = '0.3.4'
const PHOTON_WASM_FILENAME = 'photon_rs_bg.wasm'
const PHOTON_LOADER_PATH = require.resolve(`${PHOTON_NODE_PACKAGE}/photon_rs.js`)
const PHOTON_WASM_SOURCE = join(dirname(PHOTON_LOADER_PATH), PHOTON_WASM_FILENAME)
const PHOTON_LOADER_SOURCE = "const path = require('path').join(__dirname, 'photon_rs_bg.wasm');"
const PHOTON_LOADER_REPLACEMENT =
  "const path = require('path').join(require('path').dirname(process.execPath), 'photon_rs_bg.wasm');"

const EXECUTABLES = {
  'aspc-facade': 'scripts/asp-release/entries/aspc-facade.ts',
  'harness-broker': 'scripts/asp-release/entries/harness-broker.ts',
  aspd: 'scripts/asp-release/entries/aspd.ts',
  'agent-harness': 'scripts/asp-release/entries/agent-harness.ts',
} as const

/**
 * Native executables built with cargo from `crates/` (T-11835). raspd, aspd's
 * Rust front door, ships in the same release as the Bun aspd it fronts.
 */
const NATIVE_EXECUTABLES = {
  raspd: { manifest: 'crates/Cargo.toml', package: 'raspd' },
  'harness-broker-experimental': {
    manifest: 'crates/Cargo.toml',
    package: 'harness-broker-experimental',
  },
} as const

type BunExecutableName = keyof typeof EXECUTABLES
type NativeExecutableName = keyof typeof NATIVE_EXECUTABLES
type ExecutableName = BunExecutableName | NativeExecutableName
type RuntimeClosure = 'bun-compiled' | 'cargo-native'

function runtimeClosureOf(name: ExecutableName): RuntimeClosure {
  return name in NATIVE_EXECUTABLES ? 'cargo-native' : 'bun-compiled'
}

function isExecutableName(name: string): name is ExecutableName {
  return name in EXECUTABLES || name in NATIVE_EXECUTABLES
}

/** Executables every retained release has carried since T-08535. `aspd` joined in T-08539. */
const REQUIRED_EXECUTABLES: readonly ExecutableName[] = ['aspc-facade', 'harness-broker']

/** Executables whose entrypoints report the compiled-in release identity over RPC. */
const IDENTITY_BOUND_EXECUTABLES: ReadonlySet<ExecutableName> = new Set([
  'aspd',
  'harness-broker',
  'harness-broker-experimental',
  'agent-harness',
])

const WORKER_BINDINGS = {
  'codex-app-server': 'harness-broker',
  'claude-code-tmux': 'harness-broker',
  'claude-code-hrcpty': 'harness-broker',
  'antigravity-acp': 'harness-broker',
  'antigravity-cli-hrcpty': 'harness-broker',
  'muse-serve': 'harness-broker',
  'muse-cli-tmux': 'harness-broker',
  'agent-harness': 'agent-harness',
  'agent-harness-tmux': 'agent-harness',
} as const satisfies Record<string, ExecutableName>

const RELEASE_ASSETS = {
  'claude-statusline': {
    source: 'drivers/harness-claude/assets/statusline.sh',
    path: 'assets/claude/statusline.sh',
  },
  'photon-wasm': {
    source: PHOTON_WASM_SOURCE,
    path: `libexec/${PHOTON_WASM_FILENAME}`,
  },
} as const

type ReleaseAssetName = keyof typeof RELEASE_ASSETS

type ReleaseExecutable = {
  launcher: string
  launcherSha256: string
  payload: string
  payloadSha256: string
  runtimeClosure: RuntimeClosure
  /** The payload was compiled with its release identity (T-08539). */
  embeddedIdentity?: true | undefined
}

type ReleaseAsset = {
  path: string
  sha256: string
}

export type AspReleaseManifest = {
  schemaVersion: typeof RELEASE_SCHEMA
  releaseId: string
  sourceCommit: string
  builtAt: string
  platform: string
  architecture: string
  capabilities?: string[] | undefined
  executables: Partial<Record<ExecutableName, ReleaseExecutable>>
  /** Additive in v1. Historical releases omit this and retain their compiled semantics. */
  workerBindings?: Record<string, ExecutableName> | undefined
  workerPresentation?: Record<string, 'headless-only'> | undefined
  workerAlternatives?: Record<string, { executable: string; qualification: string }> | undefined
  /** Additive in v1. Historical releases may not carry release-owned assets. */
  assets?: Partial<Record<ReleaseAssetName, ReleaseAsset>> | undefined
}

export type ReleaseInspection = {
  ok: true
  releasePath: string
  releaseId: string
  sourceCommit: string
  builtAt: string
  platform: string
  architecture: string
  capabilities: string[]
  immutable: true
  executableResolution: Partial<
    Record<
      ExecutableName,
      {
        launcher: string
        payload: string
        observedReleaseId: string
        observedSourceCommit: string
        embeddedIdentity: boolean
      }
    >
  >
  workerBindings?: Record<string, ExecutableName> | undefined
  workerPresentation?: Record<string, 'headless-only'> | undefined
  workerAlternatives?: AspReleaseManifest['workerAlternatives']
  assetResolution?: Partial<Record<ReleaseAssetName, { path: string; sha256: string }>> | undefined
  runtimeClosure: 'bun-compiled'
  mutableCheckoutReferences: false
}

function fail(message: string): never {
  throw new Error(`asp-release: ${message}`)
}

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index]
    if (current === undefined || !current.startsWith('--')) fail(`unexpected argument: ${current}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for ${current}`)
    flags.set(current.slice(2), value)
    index += 1
  }
  return flags
}

function requiredFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name)?.trim()
  if (value === undefined || value.length === 0) fail(`missing --${name} <value>`)
  return value
}

function run(command: string[], cwd = REPO_ROOT): string {
  const result = Bun.spawnSync({ cmd: command, cwd, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    fail(`command failed (${command.join(' ')}): ${stderr || `exit ${result.exitCode}`}`)
  }
  return result.stdout.toString().trim()
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function releaseAssetSource(source: string): string {
  return isAbsolute(source) ? source : join(REPO_ROOT, source)
}

function escapedRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build-only closure repair for Photon 0.3.4. This is intentionally a Bun
 * plugin, not an esbuild plugin: esbuild is not in the worker closure and
 * must not become a runtime dependency merely to rewrite one source module.
 */
function photonWasmLoaderPlugin(): { plugin: Bun.Plugin; assertTransformed(): void } {
  const packageJson = JSON.parse(
    readFileSync(require.resolve(`${PHOTON_NODE_PACKAGE}/package.json`), 'utf8')
  ) as { version?: unknown }
  if (packageJson.version !== PHOTON_NODE_VERSION) {
    fail(
      `unsupported ${PHOTON_NODE_PACKAGE} version: expected ${PHOTON_NODE_VERSION}, got ${String(packageJson.version)}`
    )
  }
  const source = readFileSync(PHOTON_LOADER_PATH, 'utf8')
  const loaderOccurrences = source.split(PHOTON_LOADER_SOURCE).length - 1
  if (loaderOccurrences !== 1) {
    fail(
      `${PHOTON_NODE_PACKAGE}@${PHOTON_NODE_VERSION} loader shape changed; refusing unscoped wasm rewrite`
    )
  }
  let transformed = false
  return {
    plugin: {
      name: 'asp-release-photon-wasm-loader',
      setup(build) {
        build.onLoad({ filter: new RegExp(`^${escapedRegExp(PHOTON_LOADER_PATH)}$`) }, () => {
          transformed = true
          return {
            contents: source.replace(PHOTON_LOADER_SOURCE, PHOTON_LOADER_REPLACEMENT),
            loader: 'js',
          }
        })
      },
    },
    assertTransformed() {
      if (!transformed) {
        fail(`${PHOTON_NODE_PACKAGE}@${PHOTON_NODE_VERSION} was not in agent-harness closure`)
      }
    },
  }
}

export async function compileReleaseExecutable(
  name: ExecutableName,
  entry: string,
  payload: string,
  embeddedIdentity: string
): Promise<void> {
  const photonPlugin = name === 'agent-harness' ? photonWasmLoaderPlugin() : undefined
  const result = await Bun.build({
    entrypoints: [entry],
    compile: { outfile: payload },
    target: 'bun',
    define: { ASP_RELEASE_EMBEDDED_IDENTITY: embeddedIdentity },
    plugins: photonPlugin === undefined ? [] : [photonPlugin.plugin],
  })
  if (!result.success) {
    fail(
      `failed to compile ${name}: ${result.logs
        .map((log) => log.message)
        .join('\n')
        .trim()}`
    )
  }
  photonPlugin?.assertTransformed()
}

/**
 * Build one cargo executable from the release's source commit, as hrc-runtime
 * builds its kernel: Apple silicon builds through rbuild on build1 and pulls
 * the macOS binary back, with rbuild's local fallback when build1 is down.
 * Other platforms, or hosts without rbuild, build locally. Source paths are
 * remapped so the payload names no mutable checkout.
 */
export function buildNativeExecutable(
  name: NativeExecutableName,
  payload: string,
  sourceCommit: string,
  embeddedIdentity: string
): void {
  const { manifest, package: crate } = NATIVE_EXECUTABLES[name]
  const macTarget = process.platform === 'darwin' && process.arch === 'arm64'
  const rbuild = macTarget ? Bun.which('rbuild') : null
  const cargo = Bun.which('cargo')
  if (rbuild === null && cargo === null) {
    fail(
      `cargo is not on PATH; building ${name} needs it. Put rustup's ~/.cargo/bin, or Homebrew's keg-only /opt/homebrew/opt/rustup/bin, on PATH`
    )
  }
  const targetDir = join(REPO_ROOT, 'crates', 'target', 'asp-release')
  const built = macTarget
    ? join(targetDir, 'aarch64-apple-darwin', 'release', crate)
    : join(targetDir, 'release', crate)
  // rbuild does not forward the environment. Cargo config arguments preserve
  // the selected identity and remapping on both the remote and local paths.
  const args = [
    'build',
    '--release',
    '--locked',
    '--manifest-path',
    manifest,
    '-p',
    crate,
    '--target-dir',
    targetDir,
    '--config',
    `env.RASPD_SOURCE_COMMIT=${JSON.stringify(sourceCommit)}`,
    ...(name === 'harness-broker-experimental'
      ? ['--config', `env.RUST_BROKER_RELEASE_INFO=${JSON.stringify(embeddedIdentity)}`]
      : []),
    '--config',
    `build.rustflags=${JSON.stringify([`--remap-path-prefix=${REPO_ROOT}=agent-spaces`])}`,
  ]
  const result = Bun.spawnSync({
    cmd:
      rbuild !== null
        ? [rbuild, '--mac', '--pull', built, 'cargo', ...args]
        : [cargo ?? 'cargo', ...args, ...(macTarget ? ['--target', 'aarch64-apple-darwin'] : [])],
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...privateGitFetchEnv(process.env),
      CARGO_TARGET_DIR: targetDir,
      RASPD_SOURCE_COMMIT: sourceCommit,
      RUSTFLAGS: `--remap-path-prefix=${REPO_ROOT}=agent-spaces`,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  process.stderr.write(result.stderr)
  if (result.exitCode !== 0) {
    fail(`failed to build ${name} with cargo: ${result.stderr.toString().trim().slice(-4000)}`)
  }
  copyFileSync(built, payload, constants.COPYFILE_EXCL)
}

/**
 * cardo is a private GitHub repo pinned by https URL. Fetch it with the git
 * CLI over ssh, as hrc-runtime's node deploys do (its `_deploy-node`): cargo's
 * built-in git can't authenticate on every node, and https has no credentials
 * there. The rewrite is appended to any GIT_CONFIG_* entries already set.
 */
export function privateGitFetchEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const count = Number.parseInt(env['GIT_CONFIG_COUNT'] ?? '0', 10)
  const index = Number.isInteger(count) && count > 0 ? count : 0
  return {
    CARGO_NET_GIT_FETCH_WITH_CLI: 'true',
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'url.git@github.com:lherron/.insteadOf',
    [`GIT_CONFIG_VALUE_${index}`]: 'https://github.com/lherron/',
  }
}

function assertAbsolute(path: string, label: string): string {
  if (!isAbsolute(path)) fail(`${label} must be absolute: ${path}`)
  return resolve(path)
}

function assertDirectChild(parent: string, child: string): void {
  if (dirname(child) !== parent) fail(`refusing path outside direct release root: ${child}`)
}

function assertWithin(root: string, path: string): void {
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail(`path escapes release: ${path}`)
  }
}

function releaseId(sourceCommit: string): string {
  const compactTime = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
  return `asp-${sourceCommit.slice(0, 12)}-${compactTime}-${randomBytes(3).toString('hex')}`
}

function launcherScript(
  name: ExecutableName,
  id: string,
  sourceCommit: string,
  builtAt: string
): string {
  const info = JSON.stringify({
    schemaVersion: RELEASE_SCHEMA,
    releaseId: id,
    sourceCommit,
    builtAt,
    executable: name,
    runtimeClosure: runtimeClosureOf(name),
  })
  const offlineReader =
    name === 'harness-broker-experimental'
      ? `if [ "\${1-}" = "evidence-read" ]; then
  shift
  exec "$release_root/libexec/harness-broker" evidence-read-rust "$@"
fi
`
      : ''
  return `#!/bin/sh
set -eu
release_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
if [ "\${1-}" = "--release-info" ]; then
  printf '%s\\n' '${info}'
  exit 0
fi
export ASP_RELEASE_ID='${id}'
export ASP_RELEASE_SOURCE_COMMIT='${sourceCommit}'
export ASP_RELEASE_ROOT="$release_root"
${offlineReader}exec "$release_root/libexec/${name}" "$@"
`
}

function chmodTreeReadOnly(root: string): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${path}`)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry))
      chmodSync(path, 0o555)
      return
    }
    const executable = (stat.mode & 0o111) !== 0
    chmodSync(path, executable ? 0o555 : 0o444)
  }
  visit(root)
}

/**
 * Seal a staged release and move it into place. The root is sealed only after
 * the rename: moving a directory rewrites its `..` entry, and macOS 15 refuses
 * that for a directory its owner cannot write (macOS 26 allows it), so sealing
 * first made every build and install fail on macOS 15.
 */
function sealAndRename(staging: string, destination: string): void {
  chmodTreeReadOnly(staging)
  chmodSync(staging, 0o755)
  renameSync(staging, destination)
  chmodSync(destination, 0o555)
}

/**
 * Remove a (possibly sealed) tree. A plain recursive rm cannot unlink entries
 * of a 0555 directory, and its EACCES would replace the error that sent us here.
 */
function removeTree(root: string): void {
  if (!statExists(root)) return
  const unseal = (path: string): void => {
    const stat = lstatSync(path)
    if (!stat.isDirectory()) return
    chmodSync(path, 0o755)
    for (const entry of readdirSync(path)) unseal(join(path, entry))
  }
  unseal(root)
  rmSync(root, { recursive: true, force: true })
}

function copyTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: false, mode: 0o755 })
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry)
    const destinationPath = join(destination, entry)
    const stat = lstatSync(sourcePath)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${sourcePath}`)
    if (stat.isDirectory()) copyTree(sourcePath, destinationPath)
    else copyFileSync(sourcePath, destinationPath, constants.COPYFILE_EXCL)
  }
}

function readManifest(releasePath: string): AspReleaseManifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(releasePath, 'release.json'), 'utf8'))
  } catch (error) {
    fail(`cannot read release manifest: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) fail('release manifest is not an object')
  const manifest = parsed as Partial<AspReleaseManifest>
  if (manifest.schemaVersion !== RELEASE_SCHEMA) fail('unsupported release manifest schema')
  if (typeof manifest.releaseId !== 'string' || !/^asp-[a-zA-Z0-9._-]+$/.test(manifest.releaseId)) {
    fail('invalid release identity')
  }
  if (typeof manifest.sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.sourceCommit)) {
    fail('invalid source commit')
  }
  if (typeof manifest.builtAt !== 'string' || Number.isNaN(Date.parse(manifest.builtAt))) {
    fail('invalid build timestamp')
  }
  if (typeof manifest.executables !== 'object' || manifest.executables === null) {
    fail('missing executable manifest')
  }
  if (
    manifest.capabilities !== undefined &&
    (!Array.isArray(manifest.capabilities) ||
      manifest.capabilities.some((capability) => typeof capability !== 'string'))
  ) {
    fail('invalid release capabilities')
  }
  return manifest as AspReleaseManifest
}

function inspectAssets(
  manifest: AspReleaseManifest,
  releasePath: string,
  canonicalRoot: string
): NonNullable<ReleaseInspection['assetResolution']> {
  const resolution = {} as NonNullable<ReleaseInspection['assetResolution']>
  if (manifest.assets === undefined) return resolution
  if (
    typeof manifest.assets !== 'object' ||
    manifest.assets === null ||
    Array.isArray(manifest.assets)
  ) {
    fail('invalid release asset manifest')
  }
  for (const name of Object.keys(manifest.assets)) {
    if (!(name in RELEASE_ASSETS)) fail(`unknown release asset: ${name}`)
  }
  for (const [name, asset] of Object.entries(manifest.assets) as Array<
    [ReleaseAssetName, ReleaseAsset | undefined]
  >) {
    if (
      asset === undefined ||
      typeof asset.path !== 'string' ||
      typeof asset.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(asset.sha256)
    ) {
      fail(`invalid release asset metadata: ${name}`)
    }
    const assetPath = resolve(releasePath, asset.path)
    assertWithin(releasePath, assetPath)
    if (!realpathSync(assetPath).startsWith(`${canonicalRoot}${sep}`)) {
      fail(`${name} asset escapes release`)
    }
    if (sha256(assetPath) !== asset.sha256) fail(`${name} asset digest mismatch`)
    resolution[name] = { path: assetPath, sha256: asset.sha256 }
  }
  return resolution
}

function readDriverInventory(launcher: string, executableName: ExecutableName, cwd: string) {
  const result = Bun.spawnSync({
    cmd: [launcher, 'drivers', '--json'],
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    fail(`worker ${executableName} driver inventory failed: ${result.stderr.toString().trim()}`)
  }
  let drivers: unknown
  try {
    drivers = JSON.parse(result.stdout.toString())
  } catch {
    fail(`worker ${executableName} driver inventory returned invalid JSON`)
  }
  if (!Array.isArray(drivers)) fail(`worker ${executableName} driver inventory is not an array`)
  const inventory = new Map<string, boolean>()
  for (const entry of drivers) {
    if (typeof entry !== 'object' || entry === null) continue
    const summary = entry as Record<string, unknown>
    const kind = summary['kind']
    const available = summary['available']
    if (typeof kind !== 'string' || typeof available !== 'boolean') continue
    if (inventory.has(kind)) fail(`worker ${executableName} advertises duplicate driver: ${kind}`)
    if (executableName === RUST_CODEX_ALTERNATIVE.executable) {
      const capabilities = summary['capabilities'] as
        | {
            input?: { user?: unknown; steer?: unknown }
            control?: { stop?: unknown; snapshot?: unknown; dispose?: unknown; attach?: unknown }
            bracketMintingMode?: unknown
            continuation?: { provider?: unknown; keyKind?: unknown }
            lifecycle?: {
              runtimeRetention?: unknown
              harnessRecovery?: unknown
              turnRetry?: unknown
            }
            turns?: { concurrency?: unknown }
          }
        | undefined
      if (
        capabilities?.input?.user !== true ||
        (kind === RUST_CODEX_DRIVER &&
          (capabilities.input.steer !== true || capabilities.control?.snapshot !== true)) ||
        (RUST_CLAUDE_DRIVERS.has(kind) &&
          (capabilities.bracketMintingMode !== 'harness-evidence' ||
            capabilities.continuation?.provider !== 'anthropic' ||
            capabilities.continuation.keyKind !== 'session' ||
            capabilities.control?.attach !== true)) ||
        capabilities.control?.stop !== true ||
        capabilities.control.dispose !== true ||
        JSON.stringify(capabilities.lifecycle?.runtimeRetention) !== '["keep-alive"]' ||
        JSON.stringify(capabilities.lifecycle?.harnessRecovery) !== '["none"]' ||
        JSON.stringify(capabilities.lifecycle?.turnRetry) !== '["none"]' ||
        capabilities.turns?.concurrency !== 'single'
      ) {
        fail(`Rust worker lacks qualified unix control and retention capabilities: ${kind}`)
      }
    }
    inventory.set(kind, available)
  }
  return inventory
}

function inspectWorkerBindings(
  manifest: AspReleaseManifest,
  resolution: ReleaseInspection['executableResolution'],
  releasePath: string
): void {
  const workerBindings = manifest.workerBindings
  if (manifest.workerPresentation !== undefined) {
    const presentation = manifest.workerPresentation
    if (
      typeof presentation !== 'object' ||
      presentation === null ||
      Array.isArray(presentation) ||
      Object.entries(presentation).some(
        ([driver, restriction]) => restriction !== 'headless-only' || !workerBindings?.[driver]
      )
    ) {
      fail('invalid worker presentation restrictions')
    }
  }
  if (
    workerBindings?.['codex-app-server'] === 'harness-broker-experimental' &&
    manifest.workerPresentation?.['codex-app-server'] !== 'headless-only'
  ) {
    fail('Rust Codex worker requires a headless-only binding')
  }
  const alternatives = manifest.workerAlternatives
  if (
    alternatives !== undefined &&
    (typeof alternatives !== 'object' || alternatives === null || Array.isArray(alternatives))
  ) {
    fail('invalid Rust worker alternatives')
  }
  const alternativeBindings: [string, string][] = []
  for (const [driver, alternative] of Object.entries(alternatives ?? {})) {
    if (
      !isRustWorkerDriver(driver) ||
      !matchesRustWorkerAlternative(driver, alternative?.executable, alternative?.qualification) ||
      Object.keys(alternative).length !== 2 ||
      workerBindings?.[driver] !== 'harness-broker' ||
      manifest.workerPresentation?.[driver] !== undefined
    ) {
      fail(`invalid Rust worker alternative: ${driver}`)
    }
    alternativeBindings.push([driver, alternative.executable])
  }
  if (workerBindings === undefined) return
  if (
    typeof workerBindings !== 'object' ||
    workerBindings === null ||
    Array.isArray(workerBindings)
  ) {
    fail('invalid worker binding table')
  }
  const inventories = new Map<ExecutableName, Map<string, boolean>>()
  const bindings = [...Object.entries(workerBindings), ...alternativeBindings]
  for (const [driver, executableName] of bindings) {
    if (
      driver.length === 0 ||
      typeof executableName !== 'string' ||
      !isExecutableName(executableName)
    ) {
      fail(`invalid worker binding: ${driver}`)
    }
    const name = executableName as ExecutableName
    const executable = manifest.executables[name]
    if (executable === undefined) fail(`worker binding ${driver} names missing executable: ${name}`)
    if (executable.embeddedIdentity !== true || !IDENTITY_BOUND_EXECUTABLES.has(name)) {
      fail(`worker binding ${driver} names non-identity-bound executable: ${name}`)
    }
    const launcher = resolution[name]?.launcher
    if (launcher === undefined)
      fail(`worker binding ${driver} has no inspected executable: ${name}`)
    const inventory = inventories.get(name) ?? readDriverInventory(launcher, name, releasePath)
    inventories.set(name, inventory)
    if (!inventory.has(driver)) fail(`worker ${name} does not advertise bound driver: ${driver}`)
    if (
      name === 'harness-broker-experimental' &&
      (!(driver === RUST_CODEX_DRIVER || RUST_CLAUDE_DRIVERS.has(driver)) ||
        inventory.get(driver) !== true)
    ) {
      fail(`Rust worker binding requires a qualified, available driver: ${driver}`)
    }
  }
}

export function inspectRelease(inputPath: string): ReleaseInspection {
  const releasePath = assertAbsolute(inputPath, 'release path')
  const rootStat = lstatSync(releasePath)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    fail('release path must be a real directory')
  const manifest = readManifest(releasePath)
  if (basename(releasePath) !== manifest.releaseId) {
    fail(`release directory must equal release identity: ${manifest.releaseId}`)
  }

  const canonicalRoot = realpathSync(releasePath)
  const resolution = {} as ReleaseInspection['executableResolution']
  const visit = (path: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${path}`)
    if ((stat.mode & 0o222) !== 0) fail(`release path is writable: ${path}`)
    if (stat.isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry))
  }
  visit(releasePath)

  for (const name of Object.keys(manifest.executables)) {
    if (!isExecutableName(name)) fail(`unknown release executable: ${name}`)
  }
  for (const name of REQUIRED_EXECUTABLES) {
    if (manifest.executables[name] === undefined) fail(`missing required executable: ${name}`)
  }
  for (const name of Object.keys(manifest.executables) as ExecutableName[]) {
    const executable = manifest.executables[name]
    if (executable?.runtimeClosure !== runtimeClosureOf(name)) {
      fail(`invalid runtime closure for ${name}`)
    }
    const launcher = resolve(releasePath, executable.launcher)
    const payload = resolve(releasePath, executable.payload)
    assertWithin(releasePath, launcher)
    assertWithin(releasePath, payload)
    if (!realpathSync(launcher).startsWith(`${canonicalRoot}${sep}`))
      fail(`${name} launcher escapes release`)
    if (!realpathSync(payload).startsWith(`${canonicalRoot}${sep}`))
      fail(`${name} payload escapes release`)
    accessSync(launcher, constants.X_OK)
    accessSync(payload, constants.X_OK)
    if (sha256(launcher) !== executable.launcherSha256) fail(`${name} launcher digest mismatch`)
    if (sha256(payload) !== executable.payloadSha256) fail(`${name} payload digest mismatch`)
    const payloadBytes = readFileSync(payload)
    if (
      executable.embeddedIdentity === true &&
      !(
        payloadBytes.includes(Buffer.from(manifest.releaseId)) &&
        payloadBytes.includes(Buffer.from(manifest.sourceCommit))
      )
    ) {
      fail(`${name} payload does not embed its release identity`)
    }
    for (const mutableRoot of [REPO_ROOT, resolve(REPO_ROOT, '..', 'hrc-runtime')]) {
      if (payloadBytes.includes(Buffer.from(mutableRoot))) {
        fail(`${name} payload retains mutable checkout reference: ${mutableRoot}`)
      }
    }
    const identityResult = Bun.spawnSync({
      cmd: [name === 'harness-broker-experimental' ? payload : launcher, '--release-info'],
      cwd: releasePath,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (identityResult.exitCode !== 0) {
      fail(`${name} release identity probe failed: ${identityResult.stderr.toString().trim()}`)
    }
    let identity: Record<string, unknown>
    try {
      identity = JSON.parse(identityResult.stdout.toString()) as Record<string, unknown>
    } catch {
      fail(`${name} release identity probe returned invalid JSON`)
    }
    if (
      identity['releaseId'] !== manifest.releaseId ||
      identity['sourceCommit'] !== manifest.sourceCommit ||
      identity['executable'] !== name ||
      identity['runtimeClosure'] !== executable.runtimeClosure ||
      (name === 'harness-broker-experimental' && identity['builtAt'] !== manifest.builtAt)
    ) {
      fail(`${name} release identity does not match the manifest`)
    }
    resolution[name] = {
      launcher,
      payload,
      observedReleaseId: manifest.releaseId,
      observedSourceCommit: manifest.sourceCommit,
      embeddedIdentity: executable.embeddedIdentity === true,
    }
  }

  const workerBindings = manifest.workerBindings
  const assetResolution = inspectAssets(manifest, releasePath, canonicalRoot)
  if (workerBindings !== undefined && assetResolution['claude-statusline'] === undefined) {
    fail('binding-aware release is missing required asset: claude-statusline')
  }
  if (
    (workerBindings?.['agent-harness'] === 'agent-harness' ||
      workerBindings?.['agent-harness-tmux'] === 'agent-harness') &&
    assetResolution['photon-wasm'] === undefined
  ) {
    fail('agent-harness release worker is missing required asset: photon-wasm')
  }
  inspectWorkerBindings(manifest, resolution, releasePath)

  return {
    ok: true,
    releasePath,
    releaseId: manifest.releaseId,
    sourceCommit: manifest.sourceCommit,
    builtAt: manifest.builtAt,
    platform: manifest.platform,
    architecture: manifest.architecture,
    capabilities: [...(manifest.capabilities ?? [])],
    immutable: true,
    executableResolution: resolution,
    ...(workerBindings !== undefined ? { workerBindings: { ...workerBindings } } : {}),
    ...(manifest.workerAlternatives !== undefined
      ? { workerAlternatives: { ...manifest.workerAlternatives } }
      : {}),
    ...(manifest.workerPresentation !== undefined
      ? { workerPresentation: { ...manifest.workerPresentation } }
      : {}),
    ...(manifest.assets !== undefined ? { assetResolution } : {}),
    runtimeClosure: 'bun-compiled',
    mutableCheckoutReferences: false,
  }
}

function assertCleanSource(): string {
  const sourceCommit = run(['git', 'rev-parse', 'HEAD'])
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) fail(`unexpected source commit: ${sourceCommit}`)
  const dirty = run(['git', 'status', '--porcelain', '--untracked-files=all'])
  if (dirty.length > 0) fail('source checkout must be clean before building a release')
  return sourceCommit
}

async function buildRelease(
  outputRootInput: string,
  rustCodexCanary: boolean,
  rustClaudeCanary?: typeof RUST_CLAUDE_DRIVER | typeof RUST_CLAUDE_TMUX_DRIVER
): Promise<ReleaseInspection> {
  const outputRoot = assertAbsolute(outputRootInput, 'output root')
  mkdirSync(outputRoot, { recursive: true })
  const sourceCommit = assertCleanSource()
  const builtAt = new Date().toISOString()
  const id = releaseId(sourceCommit)
  const destination = join(outputRoot, id)
  const staging = join(outputRoot, `.${id}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`)
  assertDirectChild(outputRoot, destination)
  assertDirectChild(outputRoot, staging)
  mkdirSync(join(staging, 'libexec'), { recursive: true, mode: 0o755 })

  try {
    const assets = {} as NonNullable<AspReleaseManifest['assets']>
    for (const [name, definition] of Object.entries(RELEASE_ASSETS) as Array<
      [ReleaseAssetName, (typeof RELEASE_ASSETS)[ReleaseAssetName]]
    >) {
      const source = releaseAssetSource(definition.source)
      const destination = join(staging, definition.path)
      mkdirSync(dirname(destination), { recursive: true, mode: 0o755 })
      copyFileSync(source, destination, constants.COPYFILE_EXCL)
      chmodSync(destination, 0o755)
      assets[name] = { path: definition.path, sha256: sha256(destination) }
    }

    const executables = {} as AspReleaseManifest['executables']
    for (const name of Object.keys(EXECUTABLES) as BunExecutableName[]) {
      const payload = join(staging, 'libexec', name)
      const entry = join(REPO_ROOT, EXECUTABLES[name])
      const embeddedIdentity = JSON.stringify({ releaseId: id, sourceCommit, builtAt })
      await compileReleaseExecutable(name, entry, payload, embeddedIdentity)
      chmodSync(payload, 0o755)
      const launcher = join(staging, name)
      writeFileSync(launcher, launcherScript(name, id, sourceCommit, builtAt), { mode: 0o755 })
      executables[name] = {
        launcher: name,
        launcherSha256: sha256(launcher),
        payload: `libexec/${name}`,
        payloadSha256: sha256(payload),
        runtimeClosure: 'bun-compiled',
        ...(IDENTITY_BOUND_EXECUTABLES.has(name) ? { embeddedIdentity: true as const } : {}),
      }
    }

    for (const name of Object.keys(NATIVE_EXECUTABLES) as NativeExecutableName[]) {
      const payload = join(staging, 'libexec', name)
      buildNativeExecutable(
        name,
        payload,
        sourceCommit,
        JSON.stringify({
          schemaVersion: RELEASE_SCHEMA,
          releaseId: id,
          sourceCommit,
          builtAt,
          executable: name,
          runtimeClosure: 'cargo-native',
        })
      )
      chmodSync(payload, 0o755)
      const launcher = join(staging, name)
      writeFileSync(launcher, launcherScript(name, id, sourceCommit, builtAt), { mode: 0o755 })
      executables[name] = {
        launcher: name,
        launcherSha256: sha256(launcher),
        payload: `libexec/${name}`,
        payloadSha256: sha256(payload),
        runtimeClosure: 'cargo-native',
        ...(name === 'harness-broker-experimental' ? { embeddedIdentity: true as const } : {}),
      }
    }

    const manifest: AspReleaseManifest = {
      schemaVersion: RELEASE_SCHEMA,
      releaseId: id,
      sourceCommit,
      builtAt,
      platform: process.platform,
      architecture: process.arch,
      capabilities: [
        OFFLINE_EVIDENCE_CAPABILITY,
        FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY,
        RASPD_SOLE_CAPABILITY,
      ],
      executables,
      workerBindings: {
        ...WORKER_BINDINGS,
        ...(rustCodexCanary ? { 'codex-app-server': 'harness-broker-experimental' as const } : {}),
        ...(rustClaudeCanary ? { [rustClaudeCanary]: 'harness-broker-experimental' as const } : {}),
      },
      workerAlternatives: Object.fromEntries(
        Object.entries(RUST_WORKER_ALTERNATIVES).filter(
          ([driver]) =>
            driver !== rustClaudeCanary && !(rustCodexCanary && driver === RUST_CODEX_DRIVER)
        )
      ),
      ...(rustCodexCanary ? { workerPresentation: { [RUST_CODEX_DRIVER]: 'headless-only' } } : {}),
      assets,
    }
    writeFileSync(join(staging, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o644,
    })
    sealAndRename(staging, destination)
    const inspection = inspectRelease(destination)
    // Use the fail-closed live-process reference scan. Only sealed
    // release IDs are candidates, so concurrent hidden staging dirs survive.
    // Protect this build even if five newer builds finished in the meantime.
    try {
      const retention = pruneReleases(outputRoot, { activeReleaseId: id }, { keepRecent: 5 })
      process.stderr.write(`[asp-release] retention ${JSON.stringify(retention)}\n`)
    } catch (error) {
      // A failed reference/directory scan keeps everything; don't fail a build
      // that has already passed inspection.
      process.stderr.write(`[asp-release] retention skipped: ${String(error)}\n`)
    }
    return inspection
  } catch (error) {
    removeTree(staging)
    throw error
  }
}

function installRelease(artifactInput: string, rootInput: string): ReleaseInspection {
  const artifact = assertAbsolute(artifactInput, 'artifact path')
  const releaseRoot = assertAbsolute(rootInput, 'release root')
  const sourceInspection = inspectRelease(artifact)
  mkdirSync(releaseRoot, { recursive: true })
  const destination = join(releaseRoot, sourceInspection.releaseId)
  const staging = join(
    releaseRoot,
    `.${sourceInspection.releaseId}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`
  )
  assertDirectChild(releaseRoot, destination)
  assertDirectChild(releaseRoot, staging)
  let installed = false

  try {
    try {
      const existing = inspectRelease(destination)
      if (existing.sourceCommit !== sourceInspection.sourceCommit) {
        fail(`installed release identity collision: ${sourceInspection.releaseId}`)
      }
      return existing
    } catch (error) {
      if (statExists(destination)) throw error
    }
    copyTree(artifact, staging)
    sealAndRename(staging, destination)
    installed = true
    return inspectRelease(destination)
  } catch (error) {
    removeTree(staging)
    if (installed) removeTree(destination)
    throw error
  }
}

function statExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function usage(): never {
  fail(
    'usage: build --output-root <absolute-dir> [--codex-canary rust | --claude-hrcpty-canary rust | --claude-tmux-canary rust] | install --artifact <absolute-release> --release-root <absolute-dir> | inspect --release <absolute-release>'
  )
}

export async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args
  const flags = parseFlags(rest)
  let inspection: ReleaseInspection
  switch (command) {
    case 'build': {
      const canary = flags.get('codex-canary')
      if (canary !== undefined && canary !== 'rust') fail('expected --codex-canary rust')
      const hrcpty = flags.get('claude-hrcpty-canary')
      const tmux = flags.get('claude-tmux-canary')
      if (hrcpty !== undefined && hrcpty !== 'rust') fail('expected --claude-hrcpty-canary rust')
      if (tmux !== undefined && tmux !== 'rust') fail('expected --claude-tmux-canary rust')
      if ([canary, hrcpty, tmux].filter((value) => value !== undefined).length > 1)
        fail('select only one worker canary')
      inspection = await buildRelease(
        requiredFlag(flags, 'output-root'),
        canary === 'rust',
        tmux === 'rust'
          ? RUST_CLAUDE_TMUX_DRIVER
          : hrcpty === 'rust'
            ? RUST_CLAUDE_DRIVER
            : undefined
      )
      break
    }
    case 'install':
      inspection = installRelease(
        requiredFlag(flags, 'artifact'),
        requiredFlag(flags, 'release-root')
      )
      break
    case 'inspect':
      inspection = inspectRelease(requiredFlag(flags, 'release'))
      break
    default:
      usage()
  }
  process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
