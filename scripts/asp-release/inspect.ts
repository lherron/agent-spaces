/**
 * Fail-closed inspection of one sealed release: the tree is immutable, every
 * executable and asset matches its manifest digest and stays inside the
 * release, payloads report the manifest's identity, and bound workers qualify.
 */
import { constants, accessSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { fail } from './fail.ts'
import {
  type AspReleaseManifest,
  type AssetResolution,
  type ExecutableName,
  type ExecutableResolution,
  RELEASE_ASSETS,
  REPO_ROOT,
  REQUIRED_EXECUTABLES,
  type ReleaseAsset,
  type ReleaseAssetName,
  type ReleaseInspection,
  isExecutableName,
  readManifest,
  runtimeClosureOf,
  sha256,
} from './manifest.ts'
import { assertAbsolute } from './release-tree.ts'
import { assertWorkerAssets, inspectWorkerBindings } from './worker-bindings.ts'

function assertWithin(root: string, path: string): void {
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail(`path escapes release: ${path}`)
  }
}

function assertImmutableTree(releasePath: string): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${path}`)
    // NTFS's read-only attribute applies to files. Directories retain write bits.
    if (!(process.platform === 'win32' && stat.isDirectory()) && (stat.mode & 0o222) !== 0)
      fail(`release path is writable: ${path}`)
    if (stat.isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry))
  }
  visit(releasePath)
}

function inspectAssets(
  manifest: AspReleaseManifest,
  releasePath: string,
  canonicalRoot: string
): AssetResolution {
  const resolution = {} as AssetResolution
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

/** Probe `--release-info` and require it to match the manifest. */
function assertReportedIdentity(
  manifest: AspReleaseManifest,
  name: ExecutableName,
  probe: string,
  releasePath: string
): void {
  const identityResult = Bun.spawnSync({
    cmd: [probe, '--release-info'],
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
    identity['runtimeClosure'] !== manifest.executables[name]?.runtimeClosure ||
    (name === 'harness-broker-experimental' && identity['builtAt'] !== manifest.builtAt)
  ) {
    fail(`${name} release identity does not match the manifest`)
  }
}

export function assertWindowsRaspd(payload: string, sourceCommit: string): void {
  const result = Bun.spawnSync({ cmd: [payload, '--version'], stdout: 'pipe', stderr: 'pipe' })
  const match = /^raspd \S+ \(([a-f0-9]{40})\)$/.exec(result.stdout.toString().trim())
  if (result.exitCode !== 0 || match?.[1] !== sourceCommit)
    fail(`raspd source commit mismatch, expected ${sourceCommit}`)
}

function inspectExecutable(
  manifest: AspReleaseManifest,
  name: ExecutableName,
  releasePath: string,
  canonicalRoot: string
): NonNullable<ExecutableResolution[ExecutableName]> {
  const executable = manifest.executables[name]
  const native =
    manifest.platform === 'win32' && name === 'aspd' && executable?.implementation === 'raspd'
  if (
    native &&
    (executable.payload !== 'libexec/aspd.exe' || executable.launcher !== executable.payload)
  )
    fail('invalid Windows raspd path')
  if (executable?.runtimeClosure !== runtimeClosureOf(native ? 'raspd' : name)) {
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
  const probe = name === 'harness-broker-experimental' ? payload : launcher
  if (native) assertWindowsRaspd(payload, manifest.sourceCommit)
  else assertReportedIdentity(manifest, name, probe, releasePath)
  return {
    launcher,
    payload,
    ...(native
      ? { implementation: 'raspd' as const, payloadSha256: executable.payloadSha256 }
      : {}),
    observedReleaseId: manifest.releaseId,
    observedSourceCommit: manifest.sourceCommit,
    embeddedIdentity: executable.embeddedIdentity === true,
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
  assertImmutableTree(releasePath)

  for (const name of Object.keys(manifest.executables)) {
    if (!isExecutableName(name)) fail(`unknown release executable: ${name}`)
  }
  for (const name of REQUIRED_EXECUTABLES) {
    if (manifest.executables[name] === undefined) fail(`missing required executable: ${name}`)
  }
  const resolution = {} as ExecutableResolution
  for (const name of Object.keys(manifest.executables) as ExecutableName[]) {
    resolution[name] = inspectExecutable(manifest, name, releasePath, canonicalRoot)
  }

  const workerBindings = manifest.workerBindings
  const assetResolution = inspectAssets(manifest, releasePath, canonicalRoot)
  assertWorkerAssets(manifest, assetResolution)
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
