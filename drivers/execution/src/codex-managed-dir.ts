/**
 * A managed directory of the Codex home (`skills`, `prompts`, `space-hooks`):
 * an ordinary directory, updated in place under the home's lock. Seats of one
 * agent and project share the home, so Codex may be reading while a compile
 * writes. Only what differs from the template is touched, and every new file
 * or subtree is completed in a work directory beside it and renamed in, so a
 * reader finds each entry whole, old or new. raspd's managed_dir.rs is the
 * same algorithm.
 */
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { copyDir } from 'spaces-config'

import { pathExists } from './run/util.js'

/** Beside the managed directories, so a rename out of it stays on one volume. */
const WORK_DIR = '.asp-sync'
/** Codex installs its own skills here when it starts. */
const CODEX_SYSTEM_SKILLS = '.system'

/** Make `home/rel` match `template/rel`. A template without it empties it. */
export async function syncManagedDir(template: string, home: string, rel: string): Promise<void> {
  const src = join(template, rel)
  const dest = join(home, rel)
  if (!(await pathExists(src)) && !(await entry(dest))) return
  const work = join(home, WORK_DIR)
  // Left by a compile that died; the names inside are unique either way.
  await rm(work, { recursive: true, force: true }).catch(() => {})
  await mkdir(work, { recursive: true })
  try {
    await adopt(work, dest)
    await mirror(work, src, dest, rel === 'skills' ? CODEX_SYSTEM_SKILLS : undefined)
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

const slot = (work: string) => join(work, randomUUID())

/** Move `path` out of the home; it is deleted with the work directory. */
const retire = (work: string, path: string) => move(path, slot(work))

/**
 * Older homes link `dest` to a versioned copy. Put an ordinary directory with
 * the same content there; the copy stays for seats that name it.
 */
async function adopt(work: string, dest: string): Promise<void> {
  const current = await entry(dest)
  if (current?.isDirectory()) return
  const next = slot(work)
  await mkdir(next)
  const linked = await stat(dest).catch(() => undefined)
  if (linked?.isDirectory()) await copyDir(dest, next, { useHardlinks: false })
  if (current) await retire(work, dest)
  await move(next, dest)
}

async function mirror(work: string, src: string, dest: string, keep?: string): Promise<void> {
  const wanted = (await pathExists(src)) ? await names(src) : []
  // Removals go first: on a case-insensitive volume a skill renamed only in
  // case is one entry under both names.
  for (const name of await names(dest)) {
    if (!wanted.includes(name) && name !== keep) await retire(work, join(dest, name))
  }
  for (const name of wanted) {
    const from = join(src, name)
    const to = join(dest, name)
    const next = slot(work)
    const wantedEntry = await lstat(from)
    const current = await entry(to)
    if (current && wantedEntry.isDirectory() && current.isDirectory()) {
      await mirror(work, from, to)
      continue
    }
    if (current && (await sameLeaf(from, wantedEntry, to, current))) continue
    if (wantedEntry.isDirectory()) await copyDir(from, next, { useHardlinks: false })
    else if (wantedEntry.isSymbolicLink()) await symlink(await readlink(from), next)
    else await copyFile(from, next)
    // A rename replaces a file or link, but never swaps one for a directory.
    if (current && (current.isDirectory() || wantedEntry.isDirectory())) await retire(work, to)
    await move(next, to)
  }
}

async function entry(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** The entries `copyDir` copies. */
async function names(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() || e.isFile() || e.isSymbolicLink())
    .map((e) => e.name)
}

/** Whether two entries are the same link, or files with the same bytes that are both executable or both not. */
async function sameLeaf(a: string, aStat: Stats, b: string, bStat: Stats): Promise<boolean> {
  if (aStat.isSymbolicLink() && bStat.isSymbolicLink())
    return (await readlink(a)) === (await readlink(b))
  const executable = (s: Stats) => (s.mode & 0o111) !== 0
  return (
    aStat.isFile() &&
    bStat.isFile() &&
    aStat.size === bStat.size &&
    executable(aStat) === executable(bStat) &&
    (await readFile(a)).equals(await readFile(b))
  )
}

/**
 * Windows refuses a rename while another process has the entry, or a file under
 * it, open. Codex holds a skill file only while it reads it, so wait there.
 */
async function move(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await rename(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      const busy = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(code)
      if (!busy || tries >= 100) throw error
      await sleep(20)
    }
  }
}
