import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { HomeFile, HomeInventory } from './codex-home-inventory.js'

async function sync(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function fingerprint(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) return hash.digest('hex')
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
}

export function unchanged(file: HomeFile, current: Awaited<ReturnType<typeof lstat>>): boolean {
  return (
    current.isFile() &&
    current.dev === file.stat.dev &&
    current.ino === file.stat.ino &&
    current.size === file.stat.size &&
    current.mtimeMs === file.stat.mtimeMs &&
    current.ctimeMs === file.stat.ctimeMs
  )
}

/** Publish the verified archive before a live path can be renamed or removed. */
export async function archiveHome(
  home: HomeInventory,
  archiveRoot: string,
  check: () => HomeInventory
): Promise<string> {
  await mkdir(archiveRoot, { recursive: true, mode: 0o700 })
  const archiveStat = await lstat(archiveRoot)
  if (!archiveStat.isDirectory() || archiveStat.mode & 0o077) {
    throw new Error(`archive must be a private directory: ${archiveRoot}`)
  }

  const id = `${home.name}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`
  const destination = join(archiveRoot, id)
  const staging = await mkdtemp(join(archiveRoot, '.staging-'))
  const quarantine = join(dirname(home.path), `.retiring-${id}`)
  const dirs = new Set([staging])
  try {
    const files: { path: string; bytes: number; sha256: string }[] = []
    for (const file of home.sessions) {
      const output = join(staging, file.relativePath)
      await mkdir(dirname(output), { recursive: true, mode: 0o700 })
      for (let dir = dirname(output); dir !== staging; dir = dirname(dir)) dirs.add(dir)
      await copyFile(file.path, output, constants.COPYFILE_EXCL)
      const sourceHash = await fingerprint(file.path)
      if (
        (await lstat(output)).size !== file.stat.size ||
        !unchanged(file, await lstat(file.path)) ||
        (await fingerprint(output)) !== sourceHash
      ) {
        throw new Error(`archive verification failed: ${file.relativePath}`)
      }
      await sync(output)
      files.push({ path: file.relativePath, bytes: file.stat.size, sha256: sourceHash })
    }

    const manifest = join(staging, 'manifest.json')
    await writeFile(
      manifest,
      `${JSON.stringify(
        {
          originalPath: home.path,
          quarantine,
          fileCount: files.length,
          bytes: files.reduce((total, file) => total + file.bytes, 0),
          files,
        },
        null,
        2
      )}\n`,
      { flag: 'wx', mode: 0o600 }
    )
    await sync(manifest)
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await sync(dir)
    await rename(staging, destination)
    await sync(archiveRoot)
    await sync(dirname(archiveRoot))

    const current = check()
    if (
      current.open ||
      current.named ||
      current.unsupportedTranscript ||
      current.reachability !== home.reachability ||
      current.newest !== home.newest ||
      current.sessions.length !== home.sessions.length ||
      !current.sessions.every((file, i) => {
        const original = home.sessions[i]
        return original?.relativePath === file.relativePath && unchanged(original, file.stat)
      })
    ) {
      throw new Error(`home changed after archival: ${home.path}`)
    }

    await rename(home.path, quarantine)
    await rm(quarantine, { recursive: true })
    return destination
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
