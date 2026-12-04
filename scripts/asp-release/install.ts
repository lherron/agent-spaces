/**
 * Install an inspected release artifact into a release root by sealed copy.
 * Reinstalling the same identity is a no-op; a different commit under the
 * same identity is refused.
 */
import { mkdirSync } from 'node:fs'

import { fail } from './fail.ts'
import { inspectRelease } from './inspect.ts'
import type { ReleaseInspection } from './manifest.ts'
import {
  assertAbsolute,
  copyTree,
  releasePaths,
  removeTree,
  sealAndRename,
  statExists,
} from './release-tree.ts'

export function installRelease(artifactInput: string, rootInput: string): ReleaseInspection {
  const artifact = assertAbsolute(artifactInput, 'artifact path')
  const releaseRoot = assertAbsolute(rootInput, 'release root')
  const sourceInspection = inspectRelease(artifact)
  mkdirSync(releaseRoot, { recursive: true })
  const { destination, staging } = releasePaths(releaseRoot, sourceInspection.releaseId)
  let installed = false

  try {
    try {
      const existing = inspectRelease(destination)
      if (existing.sourceCommit !== sourceInspection.sourceCommit) {
        fail(`installed release identity collision: ${sourceInspection.releaseId}`)
      }
      return existing
    } catch (error) {
      if (statExists(destination)) throw error
    }
    copyTree(artifact, staging)
    sealAndRename(staging, destination)
    installed = true
    return inspectRelease(destination)
  } catch (error) {
    removeTree(staging)
    if (installed) removeTree(destination)
    throw error
  }
}
