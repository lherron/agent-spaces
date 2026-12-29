/**
 * Assemble one immutable release from a clean checkout: compile every payload
 * with its identity, write launchers and the manifest, seal it into the output
 * root, inspect it, and prune older builds.
 */
import { randomBytes } from 'node:crypto'
import { constants, chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import { OFFLINE_EVIDENCE_CAPABILITY } from 'spaces-harness-broker-protocol'
import {
  type RUST_CLAUDE_DRIVER,
  type RUST_CLAUDE_TMUX_DRIVER,
  RUST_CODEX_DRIVER,
  RUST_WORKER_ALTERNATIVES,
} from '../../harness/aspc-facade/src/worker-policy.ts'
import {
  FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY,
  RASPD_SOLE_CAPABILITY,
} from '../aspd-service/release-compatibility.ts'
import { pruneReleases } from '../aspd-service/release-retention.ts'
import { buildNativeExecutable, compileReleaseExecutable } from './compile.ts'
import { fail } from './fail.ts'
import { assertWindowsRaspd, inspectRelease } from './inspect.ts'
import {
  type AspReleaseManifest,
  type BunExecutableName,
  EXECUTABLES,
  type ExecutableName,
  IDENTITY_BOUND_EXECUTABLES,
  NATIVE_EXECUTABLES,
  type NativeExecutableName,
  RELEASE_ASSETS,
  RELEASE_SCHEMA,
  REPO_ROOT,
  type ReleaseAssetName,
  type ReleaseIdentity,
  type ReleaseInspection,
  releaseInfo,
  runtimeClosureOf,
  sha256,
} from './manifest.ts'
import { assertAbsolute, releasePaths, removeTree, sealAndRename } from './release-tree.ts'

const windows = process.platform === 'win32'
const WINDOWS_MIN_BUN = '1.4.5'
const payloadPath = (name: ExecutableName) => `libexec/${name}${windows ? '.exe' : ''}`

const WORKER_BINDINGS = {
  'codex-app-server': 'harness-broker',
  'claude-code-tmux': 'harness-broker',
  'claude-code-hrcpty': 'harness-broker',
  'antigravity-acp': 'harness-broker',
  'antigravity-cli-hrcpty': 'harness-broker',
  'muse-cli-hrcpty': 'harness-broker',
  'muse-serve': 'harness-broker',
  'muse-cli-tmux': 'harness-broker',
  'agent-harness': 'agent-harness',
  'agent-harness-tmux': 'agent-harness',
} as const satisfies Record<string, ExecutableName>

export type RustClaudeCanary = typeof RUST_CLAUDE_DRIVER | typeof RUST_CLAUDE_TMUX_DRIVER

function git(args: string[]): string {
  const command = ['git', ...args]
  const result = Bun.spawnSync({ cmd: command, cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    fail(`command failed (${command.join(' ')}): ${stderr || `exit ${result.exitCode}`}`)
  }
  return result.stdout.toString().trim()
}

function assertCleanSource(): string {
  const sourceCommit = git(['rev-parse', 'HEAD'])
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) fail(`unexpected source commit: ${sourceCommit}`)
  const dirty = git(['status', '--porcelain', '--untracked-files=all'])
  if (dirty.length > 0) fail('source checkout must be clean before building a release')
  return sourceCommit
}

function newReleaseId(sourceCommit: string): string {
  const compactTime = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
  return `asp-${sourceCommit.slice(0, 12)}-${compactTime}-${randomBytes(3).toString('hex')}`
}

function launcherScript(name: ExecutableName, identity: ReleaseIdentity): string {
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
  printf '%s\\n' '${releaseInfo(name, identity)}'
  exit 0
fi
export ASP_RELEASE_ID='${identity.releaseId}'
export ASP_RELEASE_SOURCE_COMMIT='${identity.sourceCommit}'
export ASP_RELEASE_ROOT="$release_root"
${offlineReader}exec "$release_root/libexec/${name}" "$@"
`
}

function stageAssets(staging: string): NonNullable<AspReleaseManifest['assets']> {
  const assets = {} as NonNullable<AspReleaseManifest['assets']>
  for (const [name, definition] of Object.entries(RELEASE_ASSETS) as Array<
    [ReleaseAssetName, (typeof RELEASE_ASSETS)[ReleaseAssetName]]
  >) {
    const source = isAbsolute(definition.source)
      ? definition.source
      : join(REPO_ROOT, definition.source)
    const destination = join(staging, definition.path)
    mkdirSync(dirname(destination), { recursive: true, mode: 0o755 })
    copyFileSync(source, destination, constants.COPYFILE_EXCL)
    chmodSync(destination, 0o755)
    assets[name] = { path: definition.path, sha256: sha256(destination) }
  }
  return assets
}

/** Write the launcher for a compiled payload and record both in the manifest. */
function recordExecutable(
  executables: AspReleaseManifest['executables'],
  staging: string,
  name: ExecutableName,
  identity: ReleaseIdentity
): void {
  const payload = join(staging, payloadPath(name))
  chmodSync(payload, 0o755)
  const launcher = windows ? payload : join(staging, name)
  if (!windows) writeFileSync(launcher, launcherScript(name, identity), { mode: 0o755 })
  executables[name] = {
    launcher: windows ? payloadPath(name) : name,
    launcherSha256: sha256(launcher),
    payload: payloadPath(name),
    payloadSha256: sha256(payload),
    runtimeClosure: runtimeClosureOf(name),
    ...(IDENTITY_BOUND_EXECUTABLES.has(name) ? { embeddedIdentity: true as const } : {}),
  }
}

type WindowsRaspd = { path: string; digest: string }

async function stageExecutables(
  staging: string,
  identity: ReleaseIdentity,
  native?: WindowsRaspd
): Promise<AspReleaseManifest['executables']> {
  const executables = {} as AspReleaseManifest['executables']
  if (native) {
    const path = assertAbsolute(native.path, 'Windows raspd')
    const payload = join(staging, payloadPath('aspd'))
    copyFileSync(path, payload, constants.COPYFILE_EXCL)
    const digest = sha256(payload)
    if (digest !== native.digest.toLowerCase()) fail('Windows raspd SHA-256 mismatch')
    assertWindowsRaspd(payload, identity.sourceCommit)
    executables.aspd = {
      implementation: 'raspd',
      launcher: payloadPath('aspd'),
      payload: payloadPath('aspd'),
      launcherSha256: digest,
      payloadSha256: digest,
      runtimeClosure: 'cargo-native',
    }
  }
  for (const name of Object.keys(EXECUTABLES) as BunExecutableName[]) {
    const payload = join(staging, payloadPath(name))
    if (native && name === 'aspd') continue
    const entry = join(REPO_ROOT, EXECUTABLES[name])
    await compileReleaseExecutable(name, entry, payload, JSON.stringify(identity))
    recordExecutable(executables, staging, name, identity)
  }
  if (windows) return executables
  for (const name of Object.keys(NATIVE_EXECUTABLES) as NativeExecutableName[]) {
    const payload = join(staging, payloadPath(name))
    buildNativeExecutable(name, payload, identity.sourceCommit, releaseInfo(name, identity))
    recordExecutable(executables, staging, name, identity)
  }
  return executables
}

/** Worker routing: the default table, with at most one driver moved onto the Rust broker. */
function workerRouting(
  rustCodexCanary: boolean,
  rustClaudeCanary: RustClaudeCanary | undefined
): Pick<AspReleaseManifest, 'workerBindings' | 'workerAlternatives' | 'workerPresentation'> {
  if (windows)
    return {
      workerBindings: {
        'antigravity-cli-hrcpty': 'harness-broker',
        'claude-code-hrcpty': 'harness-broker',
        'codex-app-server': 'harness-broker',
      },
    }
  return {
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
  }
}

export async function buildRelease(
  outputRootInput: string,
  rustCodexCanary: boolean,
  rustClaudeCanary?: RustClaudeCanary,
  native?: WindowsRaspd
): Promise<ReleaseInspection> {
  if (windows !== Boolean(native))
    fail('Windows raspd input is required exclusively for Windows releases')
  if (windows && (rustCodexCanary || rustClaudeCanary))
    fail('Rust workers are unavailable on Windows')
  // Bun 1.3.8 on Windows leaks a thread handle, with its memory, for each
  // garbage-collection helper that exits. A broker embeds the Bun that built it.
  if (windows && Bun.semver.order(Bun.version, WINDOWS_MIN_BUN) < 0)
    fail(`Windows releases need Bun ${WINDOWS_MIN_BUN} or newer; this is ${Bun.version}`)
  const outputRoot = assertAbsolute(outputRootInput, 'output root')
  mkdirSync(outputRoot, { recursive: true })
  const sourceCommit = assertCleanSource()
  const builtAt = new Date().toISOString()
  const id = newReleaseId(sourceCommit)
  const identity: ReleaseIdentity = { releaseId: id, sourceCommit, builtAt }
  const { destination, staging } = releasePaths(outputRoot, id)
  mkdirSync(join(staging, 'libexec'), { recursive: true, mode: 0o755 })

  try {
    const assets = stageAssets(staging)
    const executables = await stageExecutables(staging, identity, native)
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
      ...workerRouting(rustCodexCanary, rustClaudeCanary),
      assets,
    }
    writeFileSync(join(staging, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o644,
    })
    sealAndRename(staging, destination)
    const inspection = inspectRelease(destination)
    // The Unix process reference scan cannot qualify deletions on Windows.
    if (windows) return inspection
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
