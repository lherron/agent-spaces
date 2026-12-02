/**
 * GC command - Garbage collect unreferenced store/cache entries, and retire
 * unused scope roots.
 *
 * WHY: Over time, the store accumulates snapshots that are no longer
 * referenced by any lock file, and codex-homes accumulates scope roots no
 * agent uses. This command cleans them up.
 *
 * Roots are the project's asp-lock.json and <ASP_HOME>/global-lock.json.
 * Other projects' locks are not discoverable (nothing records the lock it was
 * built from), so snapshots and cache entries are collected only when
 * --project-only declares the loaded locks the whole root set.
 */

import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import type { Command } from 'commander'

import {
  DEFAULT_SCOPE_ROOT_MIN_AGE_DAYS,
  type GCOptions,
  type GCRootLock,
  OTHER_PROJECT_LOCKS_NONE_REASON,
  type ScopeRootGCResult,
  loadGCRoots,
  retireScopeRoots,
  runGC,
} from 'spaces-config'

import { exitWithAspError, formatBytes, resolvePaths } from '../helpers.js'
import { findProjectRoot } from '../lib.js'

function describeRoot(label: string, root: GCRootLock | { none: string }): string {
  if ('lock' in root && root.lock) {
    const spaces = Object.keys(root.lock.spaces).length
    const targets = Object.keys(root.lock.targets).length
    return `  ${label}: ${root.path} (${spaces} spaces, ${targets} targets)`
  }
  return `  ${label}: none: ${root.none}`
}

function parseMinAgeDays(value: string): number {
  const days = Number(value)
  if (!Number.isFinite(days) || days < 0) {
    throw new Error(`--min-age-days must be a non-negative number, got ${JSON.stringify(value)}`)
  }
  return days
}

function printScopeRoots(result: ScopeRootGCResult, dryRun: boolean): void {
  for (const entry of result.decisions) {
    const action = entry.retired ? 'retired' : entry.retire ? 'would retire' : 'keep'
    console.log(
      `  ${entry.name}	${action}	${entry.reason}	home=${entry.bytes}	sessions=${entry.sessionFiles}/${entry.sessionBytes}B	logs=${entry.logBytes}B	rotate=${dryRun ? entry.rotateBytes : entry.rotatedBytes}B	cache=${entry.cacheBytes}B	clone=${dryRun ? entry.cloneBytes : entry.clonedBytes}B${entry.error ? `	FAILED: ${entry.error}` : ''}`
    )
    for (const path of entry.skippedOpen) console.log(`    open, skipped ${path}`)
    for (const path of entry.skippedChanged) console.log(`    changed, skipped ${path}`)
  }
  const homes = result.decisions.filter((entry) => (dryRun ? entry.retire : entry.retired))
  const retiredBytes = homes.reduce((sum, entry) => sum + entry.bytes, 0)
  const archivedBytes = homes.reduce((sum, entry) => sum + entry.sessionAllocatedBytes, 0)
  const logBytes = result.decisions.reduce(
    (sum, entry) => sum + (dryRun ? entry.rotateBytes : entry.rotatedBytes),
    0
  )
  const cloneBytes = result.decisions.reduce(
    (sum, entry) => sum + (dryRun ? entry.cloneBytes : entry.clonedBytes),
    0
  )
  console.log(
    `Scope roots scanned: ${result.decisions.length}. ${dryRun ? 'Would retire' : 'Retired'}: ${homes.length}`
  )
  console.log(
    `Home bytes: ${retiredBytes}. Archive bytes: ${archivedBytes}. Log bytes: ${logBytes}. Cache bytes ${dryRun ? 'eligible for cloning' : 'cloned'}: ${cloneBytes}`
  )
  const total = result.decisions.reduce((sum, entry) => sum + entry.bytes, 0)
  console.log(`Scanned home bytes (shared blocks counted per file): ${total}`)
  if (result.volumeAvailableBytes) {
    console.log(`Volume available bytes: ${JSON.stringify(result.volumeAvailableBytes)}`)
  }
  if (result.stoppedPhase) console.error(`Stopped during ${result.stoppedPhase}`)
  if (result.errors) console.error(`Homes with errors: ${result.errors}`)
}

/**
 * Register the gc command.
 */
export function registerGcCommand(program: Command): void {
  program
    .command('gc')
    .description(
      'Garbage collect unreferenced store and cache entries, and retire unused scope roots'
    )
    .option('--dry-run', 'Show what would be deleted without actually deleting')
    .option('--project <path>', 'Project directory (default: auto-detect)')
    .option('--asp-home <path>', 'ASP_HOME override')
    .option(
      '--project-only',
      'Collect snapshots and cache entries against the project and global locks alone, deleting what other projects reference'
    )
    .option('--scope-roots', 'Maintain Codex homes without running store garbage collection')
    .option('--approved-plan <path>', 'Restrict Codex maintenance to a prior scope-root dry run')
    .option('--json', 'Output the Codex scope-root maintenance report as JSON')
    .option(
      '--min-age-days <days>',
      'Scope roots newer than this are kept',
      parseMinAgeDays,
      DEFAULT_SCOPE_ROOT_MIN_AGE_DAYS
    )
    .action(async (options) => {
      const { paths } = resolvePaths(options)
      const dryRun = Boolean(options.dryRun)

      try {
        if (options.scopeRoots) {
          if (options.projectOnly)
            throw new Error('--scope-roots cannot be combined with --project-only')
          const approved = options.approvedPlan
            ? (JSON.parse(await readFile(options.approvedPlan, 'utf8')) as ScopeRootGCResult)
            : undefined
          const result = await retireScopeRoots({
            aspHome: paths.aspHome,
            minAgeDays: options.minAgeDays,
            dryRun,
            ...(options.project ? { projectPath: options.project } : {}),
            ...(approved ? { approved } : {}),
          })
          if (options.json) console.log(JSON.stringify(result, null, 2))
          else printScopeRoots(result, dryRun)
          if (result.errors) process.exitCode = 1
          return
        }
        if (options.approvedPlan || options.json) {
          throw new Error('--approved-plan and --json require --scope-roots')
        }
        console.log(chalk.blue('Running garbage collection...'))
        console.log(`  Store: ${paths.snapshots}`)
        console.log(`  Cache: ${paths.cache}
`)

        const projectPath = options.project ?? (await findProjectRoot())
        // Refuses, before anything is deleted, when a lock exists but cannot be read.
        const roots = await loadGCRoots({ paths, projectPath })
        const collectStore = Boolean(options.projectOnly)

        console.log('Roots:')
        console.log(describeRoot('project lock', roots.project))
        console.log(describeRoot('global lock', roots.global))
        console.log(
          collectStore
            ? '  other project locks: not consulted (--project-only)'
            : `  other project locks: none: ${OTHER_PROJECT_LOCKS_NONE_REASON}`
        )
        console.log(
          collectStore
            ? '  snapshots and cache entries: collected against the locks above (--project-only)'
            : '  snapshots and cache entries: kept (other project locks are not discoverable; --project-only collects against the locks above)'
        )
        console.log('')

        const gcOptions: GCOptions = {
          paths,
          cwd: paths.repo,
          dryRun,
          collectStore,
        }

        const result = await runGC(roots.lockFiles, gcOptions)

        if (dryRun) {
          console.log(chalk.yellow('Dry run - no files deleted'))
          console.log('')
        }

        console.log(chalk.green('Garbage collection complete'))
        console.log(`  Snapshots removed: ${result.snapshotsDeleted}`)
        console.log(`  Cache entries removed: ${result.cacheEntriesDeleted}`)
        console.log(`  Bundle versions removed: ${result.bundleVersionsDeleted}`)
        console.log(`  Space freed: ${formatBytes(result.bytesFreed)}`)
      } catch (error) {
        exitWithAspError(error, options)
      }
    })
}
