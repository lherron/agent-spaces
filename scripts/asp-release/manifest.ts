/**
 * The standalone ASP release contract: what a release carries (executables,
 * worker bindings, assets), the `release.json` it is described by, and the
 * inspection report every release command prints.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  RUST_CLAUDE_DRIVER,
  RUST_CLAUDE_TMUX_DRIVER,
} from '../../harness/aspc-facade/src/worker-policy.ts'
import { fail } from './fail.ts'
import { PHOTON_WASM_FILENAME, PHOTON_WASM_SOURCE } from './photon.ts'

/** The checkout a release is built from, and that no payload may reference. */
export const REPO_ROOT = resolve(import.meta.dir, '..', '..')

export const RELEASE_SCHEMA = 'asp-standalone-release/v1' as const

export const RUST_CLAUDE_DRIVERS: ReadonlySet<string> = new Set([
  RUST_CLAUDE_DRIVER,
  RUST_CLAUDE_TMUX_DRIVER,
])

export const EXECUTABLES = {
  'aspc-facade': 'scripts/asp-release/entries/aspc-facade.ts',
  'harness-broker': 'scripts/asp-release/entries/harness-broker.ts',
  aspd: 'scripts/asp-release/entries/aspd.ts',
  'agent-harness': 'scripts/asp-release/entries/agent-harness.ts',
} as const

/**
 * Native executables built with cargo from `crates/` (T-11835). raspd, aspd's
 * Rust front door, ships in the same release as the Bun aspd it fronts.
 */
export const NATIVE_EXECUTABLES = {
  raspd: { manifest: 'crates/Cargo.toml', package: 'raspd' },
  'harness-broker-experimental': {
    manifest: 'crates/Cargo.toml',
    package: 'harness-broker-experimental',
  },
} as const

export type BunExecutableName = keyof typeof EXECUTABLES
export type NativeExecutableName = keyof typeof NATIVE_EXECUTABLES
export type ExecutableName = BunExecutableName | NativeExecutableName
type RuntimeClosure = 'bun-compiled' | 'cargo-native'

export function runtimeClosureOf(name: ExecutableName): RuntimeClosure {
  return name in NATIVE_EXECUTABLES ? 'cargo-native' : 'bun-compiled'
}

export function isExecutableName(name: string): name is ExecutableName {
  return name in EXECUTABLES || name in NATIVE_EXECUTABLES
}

/** Executables every retained release has carried since T-08535. `aspd` joined in T-08539. */
export const REQUIRED_EXECUTABLES: readonly ExecutableName[] = ['aspc-facade', 'harness-broker']

/** Executables whose entrypoints report the compiled-in release identity over RPC. */
export const IDENTITY_BOUND_EXECUTABLES: ReadonlySet<ExecutableName> = new Set([
  'aspd',
  'harness-broker',
  'harness-broker-experimental',
  'agent-harness',
])

export const RELEASE_ASSETS = {
  'claude-statusline': {
    source: 'drivers/harness-claude/assets/statusline.sh',
    path: 'assets/claude/statusline.sh',
  },
  'photon-wasm': {
    source: PHOTON_WASM_SOURCE,
    path: `libexec/${PHOTON_WASM_FILENAME}`,
  },
} as const

export type ReleaseAssetName = keyof typeof RELEASE_ASSETS

type ReleaseExecutable = {
  implementation?: 'raspd'
  launcher: string
  launcherSha256: string
  payload: string
  payloadSha256: string
  runtimeClosure: RuntimeClosure
  /** The payload was compiled with its release identity (T-08539). */
  embeddedIdentity?: true | undefined
}

export type ReleaseAsset = {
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

export type ExecutableResolution = Partial<
  Record<
    ExecutableName,
    {
      launcher: string
      payload: string
      implementation?: 'raspd'
      payloadSha256?: string
      observedReleaseId: string
      observedSourceCommit: string
      embeddedIdentity: boolean
    }
  >
>

export type AssetResolution = Partial<Record<ReleaseAssetName, { path: string; sha256: string }>>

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
  executableResolution: ExecutableResolution
  workerBindings?: Record<string, ExecutableName> | undefined
  workerPresentation?: Record<string, 'headless-only'> | undefined
  workerAlternatives?: AspReleaseManifest['workerAlternatives']
  assetResolution?: AssetResolution | undefined
  runtimeClosure: 'bun-compiled'
  mutableCheckoutReferences: false
}

/** One release's identity, compiled into its payloads and printed by its launchers. */
export type ReleaseIdentity = { releaseId: string; sourceCommit: string; builtAt: string }

/** The `--release-info` record of one executable; native payloads embed it verbatim. */
export function releaseInfo(name: ExecutableName, identity: ReleaseIdentity): string {
  return JSON.stringify({
    schemaVersion: RELEASE_SCHEMA,
    releaseId: identity.releaseId,
    sourceCommit: identity.sourceCommit,
    builtAt: identity.builtAt,
    executable: name,
    runtimeClosure: runtimeClosureOf(name),
  })
}

/** The digest a manifest records for a launcher, payload or asset. */
export function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function readManifest(releasePath: string): AspReleaseManifest {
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
