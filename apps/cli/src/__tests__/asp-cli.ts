/**
 * Shared harness for tests that drive the real `asp` binary.
 */

import { test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ASP_CLI = join(import.meta.dirname, '..', '..', 'bin', 'asp.js')
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const CLI_TEST_TIMEOUT_MS = 60000

// Resolve fixture roots directly — CLI tests can't use workspace package subpath imports
const V2_FIXTURES_DIR = join(REPO_ROOT, 'core', 'config', 'src', '__fixtures__', 'v2')
export const AGENT_ROOT = join(V2_FIXTURES_DIR, 'agent-root')
export const PROJECT_ROOT = join(V2_FIXTURES_DIR, 'project-root')
export const SAMPLE_FIXTURES_DIR = join(REPO_ROOT, 'integration-tests', 'fixtures')

/** A test that spawns the CLI, with a timeout sized for a cold `bun run`. */
export function cliTest(
  name: string,
  fn: Parameters<typeof test>[1],
  timeout = CLI_TEST_TIMEOUT_MS
): void {
  test(name, fn, timeout)
}

export type AspResult = { stdout: string; stderr: string; exitCode: number }

let scratchAspHome: string | undefined

/**
 * The ASP_HOME a CLI run gets when the test passes none: one temp dir per test
 * process, removed on exit. Never the caller's ASP_HOME, which on a dev host is
 * the live spaces repo (`asp agent ... --dry-run` materializes codex-homes there).
 */
export function defaultAspHome(): string {
  if (scratchAspHome === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'asp-cli-test-home-'))
    scratchAspHome = dir
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  }
  return scratchAspHome
}

/**
 * Run the asp CLI; a nonzero exit is returned, not thrown.
 *
 * Isolates both `ASP_HOME` (defaulting to {@link defaultAspHome}) and
 * `ASP_AGENTS_ROOT` (defaulting to `<ASP_HOME>/agents`) unless the caller
 * overrides them in `env`. Without an isolated `ASP_AGENTS_ROOT`, `getAgentsRoot`
 * falls back to `$HOME/praesidium/var/agents`, causing `asp install` / `add` /
 * `remove` tests to `git fetch` the host's live agents repo over SSH.
 * `ASP_DEFAULT_TASK` is cleared too: a satellite node's shell sets it, and a bare
 * `alice@demo` would resolve to that node's seat instead of `primary`.
 */
export function runAsp(args: string[], env: Record<string, string> = {}, cwd?: string): AspResult {
  const aspHome = env['ASP_HOME'] ?? defaultAspHome()
  try {
    const stdout = execFileSync('bun', ['run', ASP_CLI, ...args], {
      encoding: 'utf8',
      cwd,
      timeout: CLI_TEST_TIMEOUT_MS,
      env: {
        ...process.env,
        ASP_AGENTS_ROOT: join(aspHome, 'agents'),
        ASP_DEFAULT_TASK: '',
        ...env,
        ASP_HOME: aspHome,
        NO_COLOR: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { stdout, stderr: '', exitCode: 0 }
  } catch (err) {
    const failure = err as { stdout?: unknown; stderr?: unknown; status?: number | null }
    return {
      stdout: failure.stdout?.toString() ?? '',
      stderr: failure.stderr?.toString() ?? '',
      exitCode: failure.status ?? 1,
    }
  }
}

export type AgentInvocation = {
  scopeRef?: string
  mode?: 'query' | 'heartbeat' | 'resolve'
  prompt?: string
  harness?: 'claude' | 'codex'
  /** Adds --project-root with the v2 project fixture. */
  withProjectRoot?: boolean
  flags?: string[]
}

/** argv for `asp agent <scopeRef> <mode> [prompt]` against the v2 agent fixture. */
export function agentArgs({
  scopeRef = 'agent:alice',
  mode = 'query',
  prompt,
  harness,
  withProjectRoot = false,
  flags = [],
}: AgentInvocation): string[] {
  return [
    'agent',
    scopeRef,
    mode,
    ...(prompt !== undefined ? [prompt] : []),
    '--agent-root',
    AGENT_ROOT,
    ...(withProjectRoot ? ['--project-root', PROJECT_ROOT] : []),
    ...(harness !== undefined ? ['--harness', harness] : []),
    ...flags,
  ]
}

/** The invocation spec fields these tests read from `--dry-run --json`. */
export type DryRunSpec = {
  argv: string[]
  env: Record<string, string | undefined>
  displayCommand?: string
  codexAppServer?: { model?: string; prompt?: string; [key: string]: unknown }
}

/** `asp agent ... --dry-run --json` and its parsed invocation spec. */
export function agentDryRunSpec(
  invocation: AgentInvocation,
  env: Record<string, string> = {}
): {
  result: AspResult
  spec: DryRunSpec
} {
  const result = runAsp(
    agentArgs({
      harness: 'claude',
      ...invocation,
      flags: [...(invocation.flags ?? []), '--dry-run', '--json'],
    }),
    env
  )
  return { result, spec: (JSON.parse(result.stdout) as { spec: DryRunSpec }).spec }
}
