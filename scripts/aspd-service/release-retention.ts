/**
 * Bounded retention for release dirs, both build outputs and installed ones.
 *
 * Kept: the active release, the rollback (`previousReleaseId`), the newest
 * {@link RETAINED_RECENT_RELEASES} by release timestamp, and every release a
 * running process still runs from. An installed release is also kept while HRC
 * needs it: a finished seat's own release can be the only reader of evidence
 * HRC has not read yet, and no process shows that (T-15402).
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { type ActiveSelection, namespacePaths, readJson } from './namespace.ts'
import { windowsProcesses } from './windows-process.ts'

export const RETAINED_RECENT_RELEASES = 3
const HRC_TIMEOUT_MS = 10_000

const RELEASE_ID = /^asp-[0-9a-f]{12}-(\d{8}T\d{6}Z)-[0-9a-f]{6}$/

export type ReleasePruneResult = {
  kept: string[]
  removed: string[]
  inUse: string[]
  failed: { releaseId: string; error: string }[]
}

/** Release ids named in any running process's command line, as `<releases>/<id>`. */
export function releasesInUse(releasesDir: string, commands = runningCommands()): Set<string> {
  const inUse = new Set<string>()
  // A process may name the releases dir by its configured path or its realpath.
  const normalize = (value: string) =>
    process.platform === 'win32' ? value.replaceAll('\\', '/').toLowerCase() : value
  const prefixes = [...new Set([releasesDir, realpathSync(releasesDir)])].map(
    (dir) => `${normalize(dir).replace(/\/+$/, '')}/`
  )
  for (const raw of commands) {
    const command = normalize(raw)
    for (const prefix of prefixes) {
      let at = command.indexOf(prefix)
      while (at !== -1) {
        const id = command.slice(at + prefix.length).split(/[/\s]/, 1)[0] ?? ''
        if (RELEASE_ID.test(id)) inUse.add(id)
        at = command.indexOf(prefix, at + prefix.length)
      }
    }
  }
  return inUse
}

function runningCommands(): string[] {
  if (process.platform === 'win32') {
    const processes = windowsProcesses()
    if (!processes.length) throw new Error('Empty Windows process scan')
    return processes.flatMap((p) => [p.ExecutablePath ?? '', p.CommandLine ?? ''])
  }
  const ps = spawnSync('ps', ['-Ao', 'command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (ps.status !== 0) throw new Error(`ps failed: ${ps.stderr || ps.status}`)
  return ps.stdout.split('\n')
}

/** Paths this user's processes hold open: a process can use a release its argv never names. */
function openFiles(): string[] {
  if (process.platform === 'win32') return []
  const args = ['-nP', '-u', String(process.getuid?.()), '-Fn']
  const lsof = spawnSync('lsof', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 60_000,
  })
  // lsof exits 1 over any file it cannot stat, so its output decides.
  if (lsof.error || !lsof.stdout) throw new Error(`lsof failed: ${lsof.error ?? lsof.stderr}`)
  return lsof.stdout.split('\n')
}

/** Every release HRC still needs on this node. Throws on anything but a complete answer. */
async function releasesHrcNeeds(socketPath: string): Promise<string[]> {
  const response = await fetch('http://hrc/v1/broker-releases', {
    unix: socketPath,
    signal: AbortSignal.timeout(HRC_TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw new Error(`HRC did not answer on ${socketPath}: ${String(error)}`)
  })
  if (response.status !== 200) throw new Error(`HRC answered ${response.status}`)
  const { releases } = (await response.json()) as { releases?: { releaseId?: unknown }[] }
  if (!Array.isArray(releases)) throw new Error('HRC answered without a release list')
  return releases.map((entry) => {
    if (typeof entry?.releaseId !== 'string') throw new Error('HRC listed an entry with no id')
    return entry.releaseId
  })
}

/**
 * The step after a finished activation: remove installed releases nobody
 * needs. HRC is the one beside this namespace (`<root>/aspd` and
 * `<root>/run/hrc`), so an isolated namespace has none and keeps everything.
 * Without a complete answer nothing is removed. Never throws: the activation
 * already succeeded.
 */
export async function reclaimReleases(nsInput: string): Promise<void> {
  const p = namespacePaths(nsInput)
  const record = (line: Record<string, unknown>) =>
    appendFileSync(p.activations, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`)
  try {
    const needed = await releasesHrcNeeds(join(dirname(p.ns), 'run', 'hrc', 'hrc.sock'))
    const active = readJson<ActiveSelection>(p.active)
    if (active === undefined) throw new Error('no active release')
    const result = pruneReleases(
      p.releases,
      { activeReleaseId: active.releaseId, previousReleaseId: active.previousReleaseId },
      { needed, commands: [...runningCommands(), ...openFiles()] }
    )
    record({ event: 'releases.reclaimed', ...result })
    for (const { releaseId, error } of result.failed) {
      process.stderr.write(`[aspd-service] WARNING: could not remove ${releaseId}: ${error}\n`)
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[aspd-service] WARNING: old releases kept: ${reason}\n`)
    try {
      record({ event: 'releases.reclaim-skipped', reason })
    } catch {
      // The warning above already says it.
    }
  }
}

/** Release dirs are installed read-only; unlinking their entries needs write on each dir. */
function makeWritable(dir: string): void {
  chmodSync(dir, 0o755)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(join(dir, entry.name))
  }
}

export function pruneReleases(
  releasesDir: string,
  selection: { activeReleaseId: string; previousReleaseId?: string | null | undefined },
  options: { commands?: string[]; keepRecent?: number; needed?: string[] } = {}
): ReleasePruneResult {
  const releases = readdirSync(releasesDir)
    .filter((name) => RELEASE_ID.test(name) && statSync(join(releasesDir, name)).isDirectory())
    .sort((a, b) => (RELEASE_ID.exec(b)?.[1] ?? '').localeCompare(RELEASE_ID.exec(a)?.[1] ?? ''))
  // Fail closed: if the process scan fails, nothing is removed.
  const inUse = releasesInUse(releasesDir, options.commands)
  const keep = new Set([
    selection.activeReleaseId,
    ...(selection.previousReleaseId ? [selection.previousReleaseId] : []),
    ...releases.slice(0, options.keepRecent ?? RETAINED_RECENT_RELEASES),
    ...inUse,
    ...(options.needed ?? []),
  ])
  const result: ReleasePruneResult = { kept: [], removed: [], inUse: [...inUse], failed: [] }
  for (const releaseId of releases) {
    if (keep.has(releaseId)) {
      result.kept.push(releaseId)
      continue
    }
    try {
      const path = join(releasesDir, releaseId)
      makeWritable(path)
      rmSync(path, { recursive: true, force: true })
      result.removed.push(releaseId)
    } catch (error) {
      result.failed.push({
        releaseId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return result
}
