#!/usr/bin/env bun
/**
 * Standalone ASP release CLI: build, install and inspect immutable releases.
 * The modules under scripts/asp-release/ own each step.
 */
import {
  RUST_CLAUDE_DRIVER,
  RUST_CLAUDE_TMUX_DRIVER,
} from '../harness/aspc-facade/src/worker-policy.ts'
import { buildRelease } from './asp-release/build.ts'
import { fail } from './asp-release/fail.ts'
import { inspectRelease } from './asp-release/inspect.ts'
import { installRelease } from './asp-release/install.ts'
import type { ReleaseInspection } from './asp-release/manifest.ts'

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index]
    if (current === undefined || !current.startsWith('--')) fail(`unexpected argument: ${current}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for ${current}`)
    flags.set(current.slice(2), value)
    index += 1
  }
  return flags
}

function requiredFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name)?.trim()
  if (value === undefined || value.length === 0) fail(`missing --${name} <value>`)
  return value
}

function usage(): never {
  fail(
    'usage: build --output-root <absolute-dir> [--raspd-windows <absolute-file> --raspd-sha256 <hex>] [--codex-canary rust | --claude-hrcpty-canary rust | --claude-tmux-canary rust] | install --artifact <absolute-release> --release-root <absolute-dir> | inspect --release <absolute-release>'
  )
}

async function build(flags: Map<string, string>): Promise<ReleaseInspection> {
  const canary = flags.get('codex-canary')
  if (canary !== undefined && canary !== 'rust') fail('expected --codex-canary rust')
  const hrcpty = flags.get('claude-hrcpty-canary')
  const tmux = flags.get('claude-tmux-canary')
  if (hrcpty !== undefined && hrcpty !== 'rust') fail('expected --claude-hrcpty-canary rust')
  if (tmux !== undefined && tmux !== 'rust') fail('expected --claude-tmux-canary rust')
  if ([canary, hrcpty, tmux].filter((value) => value !== undefined).length > 1)
    fail('select only one worker canary')
  const native =
    process.platform === 'win32' || flags.has('raspd-windows') || flags.has('raspd-sha256')
  return buildRelease(
    requiredFlag(flags, 'output-root'),
    canary === 'rust',
    tmux === 'rust' ? RUST_CLAUDE_TMUX_DRIVER : hrcpty === 'rust' ? RUST_CLAUDE_DRIVER : undefined,
    native
      ? { path: requiredFlag(flags, 'raspd-windows'), digest: requiredFlag(flags, 'raspd-sha256') }
      : undefined
  )
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args
  const flags = parseFlags(rest)
  let inspection: ReleaseInspection
  switch (command) {
    case 'build':
      inspection = await build(flags)
      break
    case 'install':
      inspection = installRelease(
        requiredFlag(flags, 'artifact'),
        requiredFlag(flags, 'release-root')
      )
      break
    case 'inspect':
      inspection = inspectRelease(requiredFlag(flags, 'release'))
      break
    default:
      usage()
  }
  process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
