/**
 * Per-user launchd jobs for the aspd service (T-08553, launchd-jobs standard):
 * render a job's launch script and plist, write and adopt them, and drive
 * launchctl (bootstrap with the error-5 retry, print, kickstart, bootout).
 * Supervision: the job runs a generated launch script that `exec`s the
 * selected release with a literal environment, so the job pid IS the daemon
 * and launchd's SIGTERM is the existing graceful retire.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { RETIRE_TIMEOUT_MS, awaitPidExit } from './daemon-process.ts'
import { type LaunchdSupervisor, fail } from './namespace.ts'

export {
  prepareActivatedExecutables,
  renderLaunchScript as renderLaunchdScript,
} from './daemon-launch.ts'

const BOOTSTRAP_ATTEMPTS = 4
const BOOTSTRAP_RETRY_MS = 2_000

const xmlEscape = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function renderLaunchdPlist(input: {
  label: string
  launchScript: string
  logPath: string
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xmlEscape(input.launchScript)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <!-- Without it launchd runs the job at utility priority (20), and under load its
       compile file I/O and exec sections starve behind interactive seats (T-12535). -->
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ExitTimeOut</key>
  <integer>${Math.ceil(RETIRE_TIMEOUT_MS / 1000)}</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(input.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(input.logPath)}</string>
</dict>
</plist>
`
}

export function assertLaunchdLabel(label: string): void {
  if (!/^[A-Za-z0-9.-]+$/.test(label)) fail(`invalid launchd label: ${label}`)
}

/** A per-user job: its plist lives in ~/Library/LaunchAgents under its label. */
export function launchAgentJob(label: string, launchScript: string): LaunchdSupervisor {
  const home = process.env.HOME ?? fail('HOME is required to place the launchd plist')
  return {
    kind: 'launchd',
    label,
    plistPath: join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    launchScript,
  }
}

/**
 * Write the job's plist, adopted before it reaches LaunchAgents: macOS scans
 * that folder as soon as a file lands in it, and would register the unadopted
 * job as "sh" and notify the user. The draft sits in the folder above, which is
 * on the same volume. launchd reads the plist only on bootstrap, so callers
 * write it while the job is unloaded or accept that it takes effect at the next
 * load.
 */
export function writeLaunchdPlist(job: LaunchdSupervisor, logPath: string): void {
  const agentsDir = dirname(job.plistPath)
  mkdirSync(agentsDir, { recursive: true })
  const draft = join(dirname(agentsDir), `.${basename(job.plistPath)}.tmp-${process.pid}`)
  try {
    writeFileSync(
      draft,
      renderLaunchdPlist({ label: job.label, launchScript: job.launchScript, logPath })
    )
    adoptLaunchdPlist(draft)
    renameSync(draft, job.plistPath)
  } finally {
    rmSync(draft, { force: true })
  }
}

function launchctl(args: string[]): { status: number; output: string } {
  const result = spawnSync('launchctl', args, { encoding: 'utf8', env: process.env })
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` }
}

/**
 * launchd-jobs standard: adopt the written plist with the host-local adopter
 * when one is installed (no adopter on mini). An adopter failure fails the
 * operation; ProgramArguments[0] becomes the praesidium-launch shim.
 */
export function adoptLaunchdPlist(plistPath: string): void {
  const adopt = spawnSync(
    '/bin/sh',
    ['-c', 'if command -v praesidium-adopt >/dev/null; then praesidium-adopt "$dst"; fi'],
    { encoding: 'utf8', env: { ...process.env, dst: plistPath } }
  )
  if (adopt.status !== 0) {
    fail(`praesidium-adopt failed for ${plistPath}: ${`${adopt.stdout}${adopt.stderr}`.trim()}`)
  }
}

/** Bootstrap, retrying launchd's transient error 5 that can follow a bootout. */
export async function bootstrapLaunchd(
  domain: string,
  plistPath: string,
  retryMs = BOOTSTRAP_RETRY_MS
): Promise<{ attempts: number }> {
  for (let attempt = 1; ; attempt++) {
    const booted = launchctl(['bootstrap', domain, plistPath])
    if (booted.status === 0) return { attempts: attempt }
    const transient = booted.status === 5 || /\b5: Input\/output error/.test(booted.output)
    if (!transient || attempt >= BOOTSTRAP_ATTEMPTS) {
      fail(`launchctl bootstrap failed after ${attempt} attempt(s): ${booted.output.trim()}`)
    }
    await Bun.sleep(retryMs)
  }
}

function launchdDomain(): string {
  return `gui/${process.getuid?.() ?? fail('launchd supervision needs a uid')}`
}

function launchdTarget(label: string): string {
  return `${launchdDomain()}/${label}`
}

/** Load the job from its plist in the user's domain. */
export function bootstrapJob(job: LaunchdSupervisor): Promise<{ attempts: number }> {
  return bootstrapLaunchd(launchdDomain(), job.plistPath)
}

export function launchdPid(label: string): number | undefined {
  const printed = launchctl(['print', launchdTarget(label)])
  if (printed.status !== 0) return undefined
  const match = /^\s*pid = (\d+)$/m.exec(printed.output)
  return match ? Number(match[1]) : undefined
}

export function launchdLoaded(label: string): boolean {
  return launchctl(['print', launchdTarget(label)]).status === 0
}

/** Start the loaded job; `-k` first kills a running instance (launchd's SIGTERM). */
export function kickstart(label: string, kill: boolean): void {
  const kicked = launchctl(['kickstart', ...(kill ? ['-k'] : []), launchdTarget(label)])
  if (kicked.status !== 0) {
    fail(`launchctl kickstart${kill ? ' -k' : ''} failed: ${kicked.output.trim()}`)
  }
}

/** Unload the job if it is loaded; KeepAlive cannot respawn an unloaded job. */
export function bootoutIfLoaded(label: string): void {
  if (!launchdLoaded(label)) return
  const booted = launchctl(['bootout', launchdTarget(label)])
  if (booted.status !== 0) fail(`launchctl bootout failed: ${booted.output.trim()}`)
}

export async function startJob(
  job: LaunchdSupervisor,
  logPath: string,
  replace: boolean
): Promise<void> {
  if (replace) bootoutIfLoaded(job.label)
  if (replace || !launchdLoaded(job.label)) {
    // Every load re-adopts the plist, including plists from older releases.
    writeLaunchdPlist(job, logPath)
    await bootstrapJob(job)
  } else if (launchdPid(job.label) === undefined) {
    kickstart(job.label, false)
  }
}

export async function stopJob(job: LaunchdSupervisor, pid: number | undefined): Promise<void> {
  bootoutIfLoaded(job.label)
  await awaitPidExit(pid)
}

export async function restartJob(job: LaunchdSupervisor, pid: number | undefined): Promise<void> {
  kickstart(job.label, true)
  await awaitPidExit(pid)
}
