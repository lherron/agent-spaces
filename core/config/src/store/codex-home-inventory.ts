import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants,
  type Stats,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseTargetsToml, projectTargetsPath } from '../core/config/index.js'
import { getAgentRootSearchPathForProject } from './asp-config.js'
import { sanitizeProjectAgentScopeSegment as slug } from './paths.js'

const PROJECT_AGENT_ROOT = /^[a-z0-9.-][a-z0-9._-]*_[a-z0-9._-]+$/
const RUNTIME_KEY_ROOT = /^[0-9a-f]{24}$/
const LOG_FILE = /^(logs_[0-9]+\.sqlite)(?:-(?:wal|shm|journal))?$/
const CACHE_ROOTS = ['.tmp/plugins/', 'plugins/cache/', 'cache/']

export const LOG_CAP_BYTES = 64 * 1024 * 1024

export type Reachability = 'reachable' | 'unknown_project' | 'unknown_agent' | 'ambiguous'

export interface HomeFile {
  path: string
  relativePath: string
  stat: Stats
  bytes: number
}

export interface HomeInventory {
  name: string
  path: string
  bytes: number
  newest: number
  reachability: Reachability
  sessions: HomeFile[]
  logs: HomeFile[][]
  cache: HomeFile[]
  unsupportedTranscript: boolean
  open: boolean
  named: boolean
}

function readOrMissing<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function children(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(path, entry.name))
}

export function projectPaths(workspace: string, currentProject?: string): string[] {
  const excluded = new Set([
    'var',
    'node_modules',
    '.git',
    '.Trashes',
    '.Spotlight-V100',
    '.DocumentRevisions-V100',
    '.TemporaryItems',
    '.fseventsd',
  ])
  const projects = (dir: string) => children(dir).filter((path) => !excluded.has(basename(path)))
  const direct = projects(workspace)
  const nested = direct.flatMap((path) => (lstatSync(path).isDirectory() ? projects(path) : []))
  const worktrees = join(workspace, 'under-construction')
  const worktreeDirs = readOrMissing(() => projects(worktrees)) ?? []
  const worktreeProjects = worktreeDirs.flatMap((path) =>
    lstatSync(path).isDirectory() ? projects(path) : []
  )
  return [
    ...new Set([
      ...direct,
      ...nested,
      ...worktreeProjects,
      ...(currentProject ? [resolve(currentProject)] : []),
    ]),
  ]
}

function classify(path: string, projects: string[], aspHome: string): Reachability {
  const name = basename(path)
  // Current ad-hoc ASP still generates this layout. A hash alone cannot prove retirement.
  if (RUNTIME_KEY_ROOT.test(name)) return 'reachable'
  if (!PROJECT_AGENT_ROOT.test(name)) return 'ambiguous'

  try {
    const metadata = JSON.parse(readFileSync(join(path, '.asp-runtime.json'), 'utf8')) as {
      mode?: unknown
      harnessId?: unknown
      targetName?: unknown
      projectPath?: unknown
    }
    if (
      metadata.harnessId !== 'codex' ||
      metadata.mode !== 'project' ||
      typeof metadata.targetName !== 'string' ||
      typeof metadata.projectPath !== 'string' ||
      !isAbsolute(metadata.projectPath)
    )
      return 'ambiguous'

    const agent = slug(metadata.targetName)
    const suffix = `_${agent}`
    if (!name.endsWith(suffix)) return 'ambiguous'
    const project = name.slice(0, -suffix.length)
    const matching = projects.filter((dir) => slug(basename(dir)) === project)
    const recorded = metadata.projectPath
    if (readOrMissing(() => lstatSync(recorded))) matching.push(recorded)
    else if (matching.length > 0 || slug(basename(recorded)) !== project) return 'ambiguous'
    const roots = [...new Set(matching)]
    if (roots.length === 0) return 'unknown_project'

    for (const projectRoot of roots) {
      if (!statSync(projectRoot).isDirectory()) return 'ambiguous'
      const config = { aspHome }
      const search = getAgentRootSearchPathForProject(projectRoot, config)
      if (!search.roots.length || search.warnings.length) return 'ambiguous'
      for (const dir of search.roots) {
        if (!statSync(dir).isDirectory()) return 'ambiguous'
        if (children(dir).some((candidate) => slug(basename(candidate)) === agent)) {
          return 'reachable'
        }
      }
      const manifest = projectTargetsPath(projectRoot)
      const toml = readOrMissing(() => readFileSync(manifest, 'utf8'))
      if (toml) {
        const targets = parseTargetsToml(toml, manifest).targets
        if (Object.keys(targets ?? {}).some((target) => slug(target) === agent)) return 'reachable'
      }
    }
    return 'unknown_agent'
  } catch {
    return 'ambiguous'
  }
}

export function isInside(path: string, parent: string): boolean {
  const rel = relative(parent, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/** Read file handles by path and inode, including open handles through aliases. */
export function openFiles(root: string): {
  paths: Set<string>
  inodes: Set<string>
} {
  const result = spawnSync('lsof', ['-nP', '-F0Din'], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  // Time Machine's unavailable SMB mount cannot alias this local home volume.
  const stderr = result.stderr?.replace(
    /lsof: WARNING: can't stat\(\) smbfs file system \/Volumes\/\.timemachine\/[^\n]+\n {6}Output information may be incomplete\.\n {6}assuming "dev=[0-9a-f]+" from mount table\n/g,
    ''
  )
  if (result.error || result.status !== 0 || stderr?.trim()) {
    throw new Error(
      `scope-root gc refused: lsof: ${result.error?.message ?? result.stderr ?? result.status}`
    )
  }
  const canonical = realpathSync(root)
  const paths = new Set<string>()
  const inodes = new Set<string>()
  let device: string | undefined
  let inode: string | undefined
  for (const field of result.stdout.split('\0')) {
    const row = field.replace(/^\n/, '')
    if (row.startsWith('f')) {
      device = undefined
      inode = undefined
    } else if (row.startsWith('D')) device = row.slice(1)
    else if (row.startsWith('i')) inode = row.slice(1)
    else if (row.startsWith('n')) {
      if (device && inode) inodes.add(`${Number(device)}:${inode}`)
      const path = row.slice(1)
      if (isAbsolute(path) && (isInside(path, root) || isInside(path, canonical))) {
        paths.add(join(root, relative(isInside(path, root) ? root : canonical, path)))
      }
    }
  }
  return { paths, inodes }
}

export function fileIsOpen(file: HomeFile, open: ReturnType<typeof openFiles>): boolean {
  return open.paths.has(file.path) || open.inodes.has(`${file.stat.dev}:${file.stat.ino}`)
}

export function scanHome(
  path: string,
  projects: string[],
  aspHome: string,
  open: ReturnType<typeof openFiles>,
  named: boolean
): HomeInventory {
  const rootStat = lstatSync(path)
  if (!rootStat.isDirectory()) throw new Error(`home is no longer a directory: ${path}`)
  const home: HomeInventory = {
    name: basename(path),
    path,
    bytes: 0,
    newest: 0,
    reachability: classify(path, projects, aspHome),
    sessions: [],
    logs: [],
    cache: [],
    unsupportedTranscript: false,
    open: [...open.paths].some((file) => isInside(file, path)),
    named,
  }
  const families = new Map<string, HomeFile[]>()
  const walk = (filePath: string): void => {
    const stat = lstatSync(filePath)
    if (stat.dev !== rootStat.dev) throw new Error(`nested filesystem in home: ${filePath}`)
    const relativePath = relative(path, filePath)
    const file = { path: filePath, relativePath, stat, bytes: stat.blocks * 512 }
    home.bytes += file.bytes
    home.newest = Math.max(home.newest, stat.mtimeMs)
    if (!home.open && fileIsOpen(file, open)) home.open = true

    const inHome = relativePath.replace(/^home\//, '')
    const transcript =
      /^(?:(?:sessions|archived_sessions)\/.*\.jsonl|history\.jsonl|session_index\.jsonl)$/.test(
        inHome
      )
    if (transcript && stat.isFile()) home.sessions.push(file)
    if (
      !stat.isDirectory() &&
      (inHome === 'sessions' ||
        inHome === 'archived_sessions' ||
        relativePath === 'home' ||
        (stat.isSymbolicLink() &&
          (transcript ||
            inHome.startsWith('sessions/') ||
            inHome.startsWith('archived_sessions/'))))
    )
      home.unsupportedTranscript = true

    {
      const family = LOG_FILE.exec(inHome)?.[1]
      if (family) {
        const key = relativePath.slice(0, relativePath.indexOf(family) + family.length)
        const files = families.get(key)
        if (files) files.push(file)
        else families.set(key, [file])
      }
      if (
        stat.isFile() &&
        CACHE_ROOTS.some((prefix) => inHome.startsWith(prefix)) &&
        !inHome.includes('/.git/') &&
        !inHome.endsWith('.lock') &&
        stat.size > 0
      ) {
        home.cache.push(file)
      }
    }
    if (stat.isDirectory()) {
      for (const child of readdirSync(filePath)) walk(join(filePath, child))
    }
  }
  walk(path)
  home.logs = [...families.values()]
  home.sessions.sort((a, b) => {
    if (a.relativePath < b.relativePath) return -1
    return a.relativePath > b.relativePath ? 1 : 0
  })
  return home
}

export function workspaceRoot(): string {
  return resolve(homedir(), 'praesidium')
}

export function digest(file: HomeFile): string | undefined {
  let fd: number
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (
      stat.size !== file.stat.size ||
      stat.ino !== file.stat.ino ||
      stat.dev !== file.stat.dev ||
      stat.ctimeMs !== file.stat.ctimeMs
    ) {
      return
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, 1024 * 1024))
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null)
      if (length === 0) return hash.digest('hex')
      hash.update(buffer.subarray(0, length))
    }
  } finally {
    closeSync(fd)
  }
}
