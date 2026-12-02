/** Filesystem-only maintenance for persistent Codex homes. */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { copyFile, lstat, rename, rm, utimes } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { atomicWriteJson } from '../core/atomic.js'
import { withLock } from '../core/locks.js'
import { archiveHome, unchanged } from './codex-home-archive.js'
import {
  type HomeFile,
  type HomeInventory,
  LOG_CAP_BYTES,
  digest,
  fileIsOpen,
  openFiles,
  projectPaths,
  scanHome,
  workspaceRoot,
} from './codex-home-inventory.js'

export const DEFAULT_SCOPE_ROOT_MIN_AGE_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export type ScopeRootReason =
  | HomeInventory['reachability']
  | 'live'
  | 'age'
  | 'unsafe'
  | 'unreadable'
export interface ScopeRootDecision {
  name: string
  path: string
  reason: ScopeRootReason
  retire: boolean
  retired: boolean
  bytes: number
  sessionFiles: number
  sessionBytes: number
  sessionAllocatedBytes: number
  logBytes: number
  rotateBytes: number
  rotatedBytes: number
  cacheBytes: number
  cloneBytes: number
  clonedBytes: number
  skippedOpen: string[]
  skippedOpenBytes: number
  skippedChanged: string[]
  skippedChangedBytes: number
  archive?: string
  error?: string
}

export interface ScopeRootGCResult {
  aspHome: string
  decisions: ScopeRootDecision[]
  errors: number
  code: 'scope-root-maintenance'
  apfs: boolean
  stoppedPhase?: 'retirement' | 'rotation' | 'cloning'
  volumeAvailableBytes?: {
    before: number | null
    afterRetirement: number | null
    afterRotation: number | null
    afterCloning: number | null
  }
}

export interface ScopeRootGCOptions {
  aspHome: string
  projectPath?: string
  minAgeDays?: number
  dryRun?: boolean
  approved?: ScopeRootGCResult
}

export function runningProcessTexts(): string[] {
  const args = process.platform === 'linux' ? ['axeww', '-o', 'args'] : ['-AEww', '-o', 'command']
  const ps = spawnSync('ps', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (ps.status !== 0 || ps.error) {
    throw new Error(
      `scope-root gc refused: ps failed: ${ps.error?.message ?? ps.stderr ?? ps.status}`
    )
  }
  return ps.stdout.split('\n')
}

export function scopeRootsInUse(codexHomesPrefixes: string[], texts: string[]): Set<string> {
  const inUse = new Set<string>()
  const prefixes = [...new Set(codexHomesPrefixes.map((dir) => `${dir.replace(/\/+$/, '')}/`))]
  for (const text of texts) {
    for (const prefix of prefixes) {
      let at = text.indexOf(prefix)
      while (at !== -1) {
        const name = text.slice(at + prefix.length).split(/[/\s:"',;=]/, 1)[0] ?? ''
        if (name) inUse.add(name)
        at = text.indexOf(prefix, at + prefix.length)
      }
    }
  }
  return inUse
}

function sumBytes(files: HomeFile[]): number {
  return files.reduce((sum, file) => sum + file.bytes, 0)
}

function logCanRotate(files: HomeFile[], open: ReturnType<typeof openFiles>): boolean {
  return (
    sumBytes(files) > LOG_CAP_BYTES &&
    files.some((file) => file.path.endsWith('.sqlite')) &&
    files.every((file) => file.stat.isFile() && file.stat.nlink === 1 && !fileIsOpen(file, open))
  )
}

async function rotateLogs(files: HomeFile[]): Promise<void> {
  const db = files.find((file) => file.path.endsWith('.sqlite'))
  if (!db) throw new Error('missing main log database')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const path = db.path + suffix
    if (files.some((file) => file.path === path)) continue
    try {
      await lstat(path)
      throw new Error(`log family changed: ${path}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  for (const file of files) {
    if (!unchanged(file, await lstat(file.path))) throw new Error(`log changed: ${file.path}`)
  }
  // Remove sidecars first, so even an interrupted run cannot leave an old WAL
  // beside a newly created database. This family contains disposable logs.
  for (const file of files) if (file !== db) await rm(file.path)
  await rm(db.path)
}

interface CacheClone {
  source: HomeFile
  target: HomeFile
  decision: ScopeRootDecision
}

function fileKey(file: HomeFile): string {
  const { dev, ino, size, ctimeMs, mtimeMs } = file.stat
  return `${dev}:${ino}:${size}:${ctimeMs}:${mtimeMs}`
}

async function cacheMatches(file: HomeFile): Promise<boolean> {
  try {
    return unchanged(file, await lstat(file.path))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

async function cloneCacheFile(source: HomeFile, target: HomeFile): Promise<string | undefined> {
  const stage = join(dirname(target.path), `.asp-clone-${randomUUID()}`)
  const stillMatches = async () => (await cacheMatches(source)) && (await cacheMatches(target))
  try {
    if (!(await stillMatches())) return
    try {
      await copyFile(source.path, stage, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !(await stillMatches())) return
      throw error
    }
    await utimes(stage, target.stat.atime, target.stat.mtime)
    if (!(await stillMatches())) return
    await rename(stage, target.path)
    return fileKey({ ...target, stat: lstatSync(target.path) })
  } finally {
    await rm(stage, { force: true })
  }
}

function readCloneRecord(path: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return {}
  }
}

function volumeAvailableBytes(root: string): number | null {
  const df = spawnSync('df', ['-Pk', root], { encoding: 'utf8' })
  if (df.status !== 0) return null
  const line = df.stdout.split('\n')[1]
  const bytes = Number(line?.trim().split(/\s+/)[3]) * 1024
  return Number.isFinite(bytes) ? bytes : null
}

function listRoots(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'archive'
      )
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
}

async function planCacheClones(
  candidates: Map<string, { file: HomeFile; decision: ScopeRootDecision }[]>,
  existing: Record<string, string>,
  approved?: Map<string, ScopeRootDecision>
): Promise<CacheClone[]> {
  const clones: CacheClone[] = []
  let groups = 0
  for (const peers of candidates.values()) {
    if (++groups % 256 === 0) await setImmediate()
    if (peers.length < 2) continue
    const sources = new Map<string, HomeFile>()
    for (const { file, decision } of peers) {
      const hash = digest(file)
      if (!hash) {
        decision.skippedChanged.push(file.relativePath)
        decision.skippedChangedBytes += file.bytes
        continue
      }
      const source = sources.get(hash)
      if (!source) sources.set(hash, file)
      else if (
        !existing[file.path] &&
        (!approved ||
          (approved.get(decision.name)?.cloneBytes ?? 0) >= decision.cloneBytes + file.bytes)
      ) {
        decision.cloneBytes += file.bytes
        clones.push({ source, target: file, decision })
      }
    }
  }
  return clones
}

async function maintain(options: ScopeRootGCOptions): Promise<ScopeRootGCResult> {
  const aspHome = resolve(options.aspHome)
  const root = join(aspHome, 'codex-homes')
  const result: ScopeRootGCResult = {
    aspHome,
    decisions: [],
    errors: 0,
    code: 'scope-root-maintenance',
    apfs:
      process.platform === 'darwin' &&
      spawnSync('/bin/df', ['-k', '-T', 'apfs', root]).status === 0,
  }
  const names = listRoots(root)
  if (!names.length) return result
  if (
    options.approved &&
    (options.approved.code !== result.code || options.approved.aspHome !== aspHome)
  ) {
    throw new Error('scope-root gc refused: approved plan names a different ASP_HOME')
  }
  const approved =
    options.approved && new Map(options.approved.decisions.map((entry) => [entry.name, entry]))
  const cutoff = Date.now() - (options.minAgeDays ?? DEFAULT_SCOPE_ROOT_MIN_AGE_DAYS) * DAY_MS
  const projects = projectPaths(workspaceRoot(), options.projectPath)
  const initialOpen = openFiles(root)
  const named = scopeRootsInUse([root], runningProcessTexts())
  const cloneRecordPath = join(aspHome, '.codex-cache-clones.json')
  const priorClones = result.apfs ? readCloneRecord(cloneRecordPath) : {}
  const nextClones: Record<string, string> = {}
  const candidates = new Map<string, { file: HomeFile; decision: ScopeRootDecision }[]>()
  const retire: { home: HomeInventory; decision: ScopeRootDecision }[] = []
  const rotations: { families: HomeFile[][]; decision: ScopeRootDecision }[] = []

  const fail = (decision: ScopeRootDecision, error: unknown): void => {
    if (!decision.error) result.errors++
    const message = error instanceof Error ? error.message : String(error)
    decision.error = decision.error ? `${decision.error}; ${message}` : message
  }

  for (const name of names) {
    await setImmediate()
    const path = join(root, name)
    const decision: ScopeRootDecision = {
      name,
      path,
      reason: 'unreadable',
      retire: false,
      retired: false,
      bytes: 0,
      sessionFiles: 0,
      sessionBytes: 0,
      sessionAllocatedBytes: 0,
      logBytes: 0,
      rotateBytes: 0,
      rotatedBytes: 0,
      cacheBytes: 0,
      cloneBytes: 0,
      clonedBytes: 0,
      skippedOpen: [],
      skippedOpenBytes: 0,
      skippedChanged: [],
      skippedChangedBytes: 0,
    }
    result.decisions.push(decision)
    let home: HomeInventory
    try {
      home = scanHome(path, projects, aspHome, initialOpen, named.has(name))
    } catch (error) {
      fail(decision, error)
      continue
    }
    decision.bytes = home.bytes
    decision.sessionFiles = home.sessions.length
    decision.sessionBytes = home.sessions.reduce((sum, file) => sum + file.stat.size, 0)
    decision.sessionAllocatedBytes = sumBytes(home.sessions)
    decision.logBytes = sumBytes(home.logs.flat())
    decision.cacheBytes = sumBytes(home.cache)
    decision.reason = home.reachability
    const unreachable =
      home.reachability === 'unknown_project' || home.reachability === 'unknown_agent'
    if (unreachable) {
      if (home.open || home.named) decision.reason = 'live'
      else if (home.unsupportedTranscript) decision.reason = 'unsafe'
      else if (home.newest > cutoff) decision.reason = 'age'
      else if (!approved || approved.get(name)?.retire === true) {
        decision.retire = true
        retire.push({ home, decision })
        continue
      }
    }

    const families = home.logs.filter((group) => logCanRotate(group, initialOpen))
    const rotateBytes = sumBytes(families.flat())
    if (!approved || (approved.get(name)?.rotateBytes ?? 0) >= rotateBytes) {
      decision.rotateBytes = rotateBytes
      if (families.length) rotations.push({ families, decision })
    }

    if (!result.apfs) continue
    for (const file of home.cache) {
      const prior = priorClones[file.path]
      if (prior === fileKey(file)) nextClones[file.path] = prior
      if (fileIsOpen(file, initialOpen) || file.stat.nlink !== 1) continue
      const key = [
        file.relativePath.replace(/^home\//, ''),
        file.stat.size,
        file.stat.mode,
        file.stat.uid,
        file.stat.gid,
      ].join('\0')
      const peers = candidates.get(key)
      if (peers) peers.push({ file, decision })
      else candidates.set(key, [{ file, decision }])
    }
  }

  if (approved) {
    const eligible = new Map(retire.map(({ decision }) => [decision.name, decision]))
    for (const expected of approved.values()) {
      if (!expected.retire) continue
      const current = eligible.get(expected.name)
      if (
        !current ||
        current.sessionFiles !== expected.sessionFiles ||
        current.sessionBytes !== expected.sessionBytes
      ) {
        const reason = result.decisions.find(({ name }) => name === expected.name)?.reason
        throw new Error(
          `approved retirement changed: ${expected.name} (${reason ?? 'missing'}), no mutation performed`
        )
      }
    }
  }

  const clones = await planCacheClones(candidates, nextClones, approved)
  if (options.dryRun || result.errors) return result
  return applyMaintenance({
    result,
    root,
    aspHome,
    retire,
    rotations,
    clones,
    nextClones,
    cloneRecordPath,
    initialOpen,
    projectPath: options.projectPath,
    fail,
  })
}

interface PlannedMaintenance {
  result: ScopeRootGCResult
  root: string
  aspHome: string
  retire: { home: HomeInventory; decision: ScopeRootDecision }[]
  rotations: { families: HomeFile[][]; decision: ScopeRootDecision }[]
  clones: CacheClone[]
  nextClones: Record<string, string>
  cloneRecordPath: string
  initialOpen: ReturnType<typeof openFiles>
  projectPath: string | undefined
  fail: (decision: ScopeRootDecision, error: unknown) => void
}

async function applyMaintenance(plan: PlannedMaintenance): Promise<ScopeRootGCResult> {
  const {
    result,
    root,
    aspHome,
    retire,
    rotations,
    clones,
    nextClones,
    cloneRecordPath,
    initialOpen,
    projectPath,
    fail,
  } = plan
  const volume = {
    before: volumeAvailableBytes(root),
    afterRetirement: null as number | null,
    afterRotation: null as number | null,
    afterCloning: null as number | null,
  }
  result.volumeAvailableBytes = volume

  for (const { home, decision } of retire) {
    try {
      const check = () =>
        scanHome(
          home.path,
          projectPaths(workspaceRoot(), projectPath),
          aspHome,
          openFiles(root),
          scopeRootsInUse([root], runningProcessTexts()).has(home.name)
        )
      const current = check()
      if (current.open || current.named) throw new Error(`unexpected open handle: ${home.name}`)
      if (current.reachability !== home.reachability || current.newest !== home.newest) {
        throw new Error(`home changed before archival: ${home.name}`)
      }
      decision.archive = await archiveHome(home, join(aspHome, 'codex-home-archive'), check)
      decision.retired = true
    } catch (error) {
      fail(decision, error)
      result.stoppedPhase = 'retirement'
      volume.afterRetirement = volumeAvailableBytes(root)
      return result
    }
  }

  volume.afterRetirement = volumeAvailableBytes(root)
  let refreshed = 0
  let open = initialOpen
  const refresh = (): void => {
    if (Date.now() - refreshed >= 1000) {
      open = openFiles(root)
      refreshed = Date.now()
    }
  }
  for (const { families, decision } of rotations) {
    for (const group of families) {
      try {
        refresh()
        if (!logCanRotate(group, open)) {
          const database = group.find((file) => file.path.endsWith('.sqlite'))
          if (database) decision.skippedOpen.push(database.relativePath)
          decision.skippedOpenBytes += sumBytes(group)
          continue
        }
        await rotateLogs(group)
        decision.rotatedBytes += sumBytes(group)
      } catch (error) {
        fail(decision, error)
        result.stoppedPhase = 'rotation'
        volume.afterRotation = volumeAvailableBytes(root)
        return result
      }
    }
  }
  volume.afterRotation = volumeAvailableBytes(root)
  for (const { source, target, decision } of clones) {
    try {
      refresh()
      if (fileIsOpen(source, open) || fileIsOpen(target, open)) {
        decision.skippedOpen.push(target.relativePath)
        decision.skippedOpenBytes += target.bytes
        continue
      }
      const cloned = await cloneCacheFile(source, target)
      if (cloned) {
        nextClones[target.path] = cloned
        decision.clonedBytes += target.bytes
      } else {
        decision.skippedChanged.push(target.relativePath)
        decision.skippedChangedBytes += target.bytes
      }
    } catch (error) {
      fail(decision, error)
      result.stoppedPhase = 'cloning'
      break
    }
  }
  if (result.apfs) await atomicWriteJson(cloneRecordPath, nextClones, { mode: 0o600 })
  volume.afterCloning = volumeAvailableBytes(root)
  return result
}

export async function retireScopeRoots(options: ScopeRootGCOptions): Promise<ScopeRootGCResult> {
  if (options.dryRun) return maintain(options)
  return withLock(join(resolve(options.aspHome), '.codex-home-gc.lock'), () => maintain(options), {
    stale: 10 * 60 * 1000,
  })
}
