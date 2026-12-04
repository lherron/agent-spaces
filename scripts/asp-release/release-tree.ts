/**
 * Filesystem moves for sealed release trees: stage beside the destination,
 * seal read-only, rename into place, and unseal to remove.
 */
import { randomBytes } from 'node:crypto'
import {
  constants,
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { fail } from './fail.ts'

export function assertAbsolute(path: string, label: string): string {
  if (!isAbsolute(path)) fail(`${label} must be absolute: ${path}`)
  return resolve(path)
}

/**
 * The destination `<root>/<releaseId>` and a hidden staging directory beside
 * it, both refused unless they are direct children of `root`.
 */
export function releasePaths(
  root: string,
  releaseId: string
): { destination: string; staging: string } {
  const destination = join(root, releaseId)
  const staging = join(root, `.${releaseId}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`)
  for (const child of [destination, staging]) {
    if (dirname(child) !== root) fail(`refusing path outside direct release root: ${child}`)
  }
  return { destination, staging }
}

export function statExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function chmodTreeReadOnly(root: string): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${path}`)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry))
      chmodSync(path, 0o555)
      return
    }
    const executable = (stat.mode & 0o111) !== 0
    chmodSync(path, executable ? 0o555 : 0o444)
  }
  visit(root)
}

/**
 * Seal a staged release and move it into place. The root is sealed only after
 * the rename: moving a directory rewrites its `..` entry, and macOS 15 refuses
 * that for a directory its owner cannot write (macOS 26 allows it), so sealing
 * first made every build and install fail on macOS 15.
 */
export function sealAndRename(staging: string, destination: string): void {
  chmodTreeReadOnly(staging)
  chmodSync(staging, 0o755)
  renameSync(staging, destination)
  chmodSync(destination, 0o555)
}

/**
 * Remove a (possibly sealed) tree. A plain recursive rm cannot unlink entries
 * of a 0555 directory, and its EACCES would replace the error that sent us here.
 */
export function removeTree(root: string): void {
  if (!statExists(root)) return
  const unseal = (path: string): void => {
    const stat = lstatSync(path)
    if (!stat.isDirectory()) return
    chmodSync(path, 0o755)
    for (const entry of readdirSync(path)) unseal(join(path, entry))
  }
  unseal(root)
  rmSync(root, { recursive: true, force: true })
}

export function copyTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: false, mode: 0o755 })
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry)
    const destinationPath = join(destination, entry)
    const stat = lstatSync(sourcePath)
    if (stat.isSymbolicLink()) fail(`release must not contain symlinks: ${sourcePath}`)
    if (stat.isDirectory()) copyTree(sourcePath, destinationPath)
    else copyFileSync(sourcePath, destinationPath, constants.COPYFILE_EXCL)
  }
}
