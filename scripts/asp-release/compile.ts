/** Payload compilation: Bun executables with `bun build --compile`, native ones with cargo. */
import { constants, copyFileSync } from 'node:fs'
import { join } from 'node:path'

import { fail } from './fail.ts'
import {
  type BunExecutableName,
  NATIVE_EXECUTABLES,
  type NativeExecutableName,
  REPO_ROOT,
  releaseInfo,
} from './manifest.ts'
import { photonWasmLoaderPlugin } from './photon.ts'

export async function compileReleaseExecutable(
  name: BunExecutableName,
  entry: string,
  payload: string,
  embeddedIdentity: string
): Promise<void> {
  const photonPlugin = name === 'agent-harness' ? photonWasmLoaderPlugin() : undefined
  const result = await Bun.build({
    entrypoints: [entry],
    compile: { outfile: payload },
    target: 'bun',
    // CreateProcess launches the payload itself. Answer the launcher's identity
    // probe before any of the CLI entrypoints parse arguments.
    ...(process.platform === 'win32'
      ? {
          banner: `if (process.argv[2] === '--release-info') { console.log(${JSON.stringify(releaseInfo(name, JSON.parse(embeddedIdentity)))}); process.exit(0) }`,
        }
      : {}),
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
