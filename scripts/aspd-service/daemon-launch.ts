/** Generate the common daemon launch script and prepare fixed executables. */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type ActiveSelection,
  type NamespacePaths,
  type ServiceConfig,
  type Supervisor,
  fail,
} from './namespace.ts'
import { supportsFixedExecutableReleaseRoot } from './release-compatibility.ts'

const STABLE_EXECUTABLES = ['aspd', 'raspd'] as const
type StableExecutable = (typeof STABLE_EXECUTABLES)[number]
const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/** The stable executable path, also used as the macOS TCC identity. */
export function fixedExecutablePath(
  p: Pick<NamespacePaths, 'bin'>,
  program: StableExecutable
): string {
  return join(p.bin, program)
}

/**
 * Copy native daemon payloads out of an immutable release before activation.
 * The release stays byte-for-byte immutable; the signed destination is
 * atomically replaced, so rolling back to an older selection is the same flow.
 */
export function prepareActivatedExecutables(
  p: Pick<NamespacePaths, 'bin'>,
  active: Pick<ActiveSelection, 'releasePath'>,
  config: Pick<ServiceConfig, 'codeSigningIdentity'> & { capabilities?: readonly string[] } = {}
):
  | {
      signingIdentity: string | null
      executables: Record<StableExecutable, string>
    }
  | undefined {
  if (!supportsFixedExecutableReleaseRoot(config)) return undefined
  const keychain = nodeSigningKeychain()
  const signingIdentity = resolveSigningIdentity(config, keychain)
  mkdirSync(p.bin, { recursive: true, mode: 0o700 })
  const executables = {} as Record<StableExecutable, string>
  for (const program of STABLE_EXECUTABLES) {
    const source = join(active.releasePath, 'libexec', program)
    const destination = fixedExecutablePath(p, program)
    const temporary = `${destination}.tmp-${process.pid}`
    try {
      copyFileSync(source, temporary)
      chmodSync(temporary, 0o755)
      if (signingIdentity !== null) {
        signExecutable(temporary, signingIdentity, `com.praesidium.${program}`, keychain)
      }
      renameSync(temporary, destination)
      executables[program] = destination
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }
  return { signingIdentity, executables }
}

/**
 * The node's code-signing identity, shared by every praesidium daemon on a
 * macOS node (var/agents/references/macos-code-signing.md). A certificate
 * signature gives the fixed executable a designated requirement of identifier
 * plus certificate, so TCC grants such as removable-volume access survive
 * rebuilds; an ad hoc signature's requirement is the build's cdhash, and every
 * release asks again at a console nobody watches.
 */
const NODE_SIGNING_IDENTITY = 'Praesidium Local Code Signing'

type SigningKeychain = { path: string; passwordFile: string }

function nodeSigningKeychain(): SigningKeychain {
  return {
    path:
      process.env.PRAESIDIUM_CODESIGN_KEYCHAIN ??
      join(homedir(), 'Library', 'Keychains', 'praesidium-codesign.keychain-db'),
    passwordFile:
      process.env.PRAESIDIUM_CODESIGN_KEYCHAIN_PASSWORD_FILE ??
      join(homedir(), 'praesidium', 'var', 'codesign', 'praesidium-codesign.keychain.password'),
  }
}

/**
 * An explicit identity (config, then env) wins, and `-` forces ad hoc. Otherwise
 * a node with the signing keychain signs as the node identity, and one without
 * it signs ad hoc. Linux does not sign.
 */
function resolveSigningIdentity(
  config: Pick<ServiceConfig, 'codeSigningIdentity'>,
  keychain: SigningKeychain
): string | null {
  if (process.platform === 'linux') return null
  const configured = (
    config.codeSigningIdentity ?? process.env.PRAESIDIUM_CODE_SIGNING_IDENTITY
  )?.trim()
  if (configured) return configured
  return existsSync(keychain.path) ? NODE_SIGNING_IDENTITY : '-'
}

/**
 * Sign the way every praesidium signer does: unlock the signing keychain from
 * its password file (a seat or ssh session never sees the console's unlocked
 * keychains, and a locked one raises a dialog), then sign by the certificate's
 * SHA-1 restricted to that keychain, so a same-named certificate elsewhere is
 * never picked. An identity the keychain does not hold signs by name.
 */
function signExecutable(
  file: string,
  identity: string,
  identifier: string,
  keychain: SigningKeychain
): void {
  let args = ['-f', '-s', identity, '-i', identifier]
  if (identity !== '-' && existsSync(keychain.path)) {
    const hash = keychainIdentityHash(identity, keychain)
    if (hash !== undefined) {
      args = ['-f', '-s', hash, '--keychain', keychain.path, '-i', identifier, '--timestamp=none']
    }
  }
  const signed = spawnSync('codesign', [...args, file], { encoding: 'utf8' })
  if (signed.status !== 0) {
    fail(`codesign ${identifier} as "${identity}" failed: ${commandOutput(signed)}`)
  }
  const verified = spawnSync('codesign', ['--verify', '--strict', file], { encoding: 'utf8' })
  if (verified.status !== 0) {
    fail(`signed ${identifier} does not verify: ${commandOutput(verified)}`)
  }
}

function keychainIdentityHash(identity: string, keychain: SigningKeychain): string | undefined {
  if (!existsSync(keychain.passwordFile)) {
    fail(`no keychain password file ${keychain.passwordFile} for ${keychain.path}`)
  }
  const password = readFileSync(keychain.passwordFile, 'utf8').replace(/\r?\n$/, '')
  const unlocked = spawnSync('security', ['unlock-keychain', '-p', password, keychain.path], {
    encoding: 'utf8',
  })
  if (unlocked.status !== 0) {
    fail(`cannot unlock signing keychain ${keychain.path}: ${commandOutput(unlocked)}`)
  }
  const listed = spawnSync('security', ['find-identity', '-p', 'codesigning', keychain.path], {
    encoding: 'utf8',
  })
  for (const line of (listed.stdout ?? '').split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(.*)"/.exec(line)
    if (match?.[2] === identity) return match[1]
  }
  return undefined
}

function commandOutput(result: { stdout?: string | null; stderr?: string | null }): string {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
}

/**
 * The supervised job's program. Everything is literal: the selected release, the
 * socket and the complete environment (`env -i`), so nothing ambient from
 * the supervisor reaches the daemon. `exec` keeps the job pid as the daemon pid.
 */
export function renderLaunchScript(input: {
  ns: string
  socketPath: string
  releaseId: string
  releasePath: string
  /** Fixed executable path rather than a release-relative launcher. */
  executablePath: string
  /** Legacy releases retain their launchers, which derive their own root. */
  explicitReleaseRoot?: boolean | undefined
  env: Record<string, string>
  logPath: string
  /** aspd's own request log (`aspd serve --log`). */
  requestLogPath: string
  /** The release executable to run; `raspd` for the front door (default `aspd`). */
  program?: 'aspd' | 'raspd' | undefined
  /** Arguments after `--socket <path>`, before `--log` (raspd's `--upstream`). */
  extraArgs?: string[] | undefined
}): string {
  const program = input.program ?? 'aspd'
  const record = join(input.ns, 'run', `${program}.json`)
  // printf fills the pid and start time; every literal sits inside one quoted format.
  const format = `${JSON.stringify({
    pid: 0,
    releaseId: input.releaseId,
    releasePath: input.releasePath,
    startedAt: '',
    logPath: input.logPath,
    requestLogPath: input.requestLogPath,
    executablePath: input.executablePath,
  })
    .replaceAll('%', '%%')
    .replace('"pid":0', '"pid":%s')
    .replace('"startedAt":""', '"startedAt":"%s"')}\\n`
  const env = Object.keys(input.env)
    .sort()
    .map((key) => shellQuote(`${key}=${input.env[key]}`))
    .join(' ')
  return [
    '#!/bin/sh',
    '# Generated by agent-spaces scripts/aspd-service.ts on activation; do not edit.',
    'set -eu',
    `cd ${shellQuote(input.ns)}`,
    // Append mode (O_APPEND) for the supervisor's file, however the supervisor opened
    // it, so the collective copytruncate rotation (logging standard L4) never
    // leaves an offset gap. aspd does not rotate either of its logs.
    `exec >>${shellQuote(input.logPath)} 2>&1`,
    'started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    `printf ${shellQuote(format)} "$$" "$started_at" >${shellQuote(`${record}.tmp`)}`,
    `mv ${shellQuote(`${record}.tmp`)} ${shellQuote(record)}`,
    `exec /usr/bin/env -i ${env} ${shellQuote(input.executablePath)} serve --socket ${shellQuote(input.socketPath)}${(input.extraArgs ?? []).map((arg) => ` ${shellQuote(arg)}`).join('')}${input.explicitReleaseRoot === false ? '' : ` --release-root ${shellQuote(input.releasePath)}`} --log ${shellQuote(input.requestLogPath)}`,
    '',
  ].join('\n')
}

/** Write the job's launch script (atomic, owner-only executable). */
export function writeLaunchScript(job: Pick<Supervisor, 'launchScript'>, script: string): void {
  const tmp = `${job.launchScript}.tmp-${process.pid}`
  writeFileSync(tmp, script, { mode: 0o700 })
  renameSync(tmp, job.launchScript)
}
