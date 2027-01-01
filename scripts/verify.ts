/**
 * `just verify <module>[:<filter>]...`: verify the modules a change touched.
 *
 * It refuses to run without a module, because the full gate takes over ten
 * minutes and a change to one driver needs none of the rest of it.
 *
 *   just verify harness-broker                 one workspace package
 *   just verify harness-broker:muse-serve      only its test files whose path contains muse-serve
 *   just verify raspd:muse                     one crate, only the tests whose name contains muse
 *   just verify scripts:verify-run             the repo scripts' own tests
 *   just verify all                            everything; what CI runs after a push
 *
 * A package is named by its directory, its path or its package name. Its
 * dependencies are built first; its dependents are not tested, so name them too
 * when an interface changed. A filter that matches no test fails the run.
 */

import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { runBoundedStep, stepTimeoutMs } from './lib/bounded-step.ts'
import { isTestFile } from './lib/hook-optimization.ts'
import { testGitGuardEnvironment } from './lib/test-git-guard.ts'
import { withScratchUsageMetrics } from './lib/usage-metrics-isolation.ts'
import { type WorkspacePackage, discoverWorkspacePackages } from './lib/workspace-graph.ts'

const LOG = '[verify]'
const root = join(import.meta.dir, '..')

type Module =
  | { kind: 'package'; workspace: WorkspacePackage; filter?: string }
  | { kind: 'crate'; name: string; filter?: string }
  | { kind: 'scripts'; filter?: string }

interface Step {
  label: string
  command: string[]
  cwd?: string
  diagnostics?: (env: NodeJS.ProcessEnv) => Promise<void>
}

const packages = await discoverWorkspacePackages(root)
const crates = readdirSync(join(root, 'crates'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== 'target')
  .map((entry) => entry.name)

function directoryName(workspace: WorkspacePackage): string {
  return workspace.relativePath.split('/').pop() as string
}

function refuse(reason: string): never {
  console.error(`${LOG} ${reason}

usage: just verify <module>[:<filter>]...     e.g. just verify raspd:muse harness-broker:muse-serve

packages: ${packages.map(directoryName).sort().join(' ')}
crates:   ${crates.join(' ')}
other:    scripts
CI only:  all (the full gate, over ten minutes)`)
  process.exit(2)
}

function parse(arg: string): Module {
  const split = arg.indexOf(':')
  const name = split === -1 ? arg : arg.slice(0, split)
  const filter = split === -1 ? undefined : arg.slice(split + 1)
  if (filter === '') refuse(`${arg}: the filter is empty`)
  if (name === 'scripts') return { kind: 'scripts', filter }
  if (crates.includes(name)) return { kind: 'crate', name, filter }
  // A directory wins over a package name: `agent-spaces` is the compiler package.
  const workspace =
    packages.find((pkg) => directoryName(pkg) === name || pkg.relativePath === name) ??
    packages.find((pkg) => pkg.name === name)
  if (!workspace) refuse(`unknown module: ${name}`)
  return { kind: 'package', workspace, filter }
}

/** Test files under `directory` whose path within it contains `filter`. */
function matchingTests(directory: string, filter: string): string[] {
  const files = [...new Bun.Glob('**/*').scanSync({ cwd: join(root, directory) })]
    .filter((path) => isTestFile(path) && !/(^|\/)(dist|node_modules)\//.test(path))
    .filter((path) => path.includes(filter))
    .sort()
  if (files.length === 0) refuse(`${directory}: no test file path contains "${filter}"`)
  return files.map((path) => `./${directory}/${path}`)
}

function packageSteps(workspace: WorkspacePackage, filter: string | undefined): Step[] {
  const { name, relativePath, absolutePath, scripts } = workspace
  const run = (script: string) => ['bun', 'run', '--filter', name, script]
  const steps: Step[] = [
    { label: `${name} lint`, command: ['bunx', 'biome', 'check', relativePath] },
    { label: `${name} typecheck`, command: run('typecheck') },
  ]
  if (filter === undefined) return [...steps, { label: `${name} test`, command: run('test') }]
  // Some suites run from the repo root; keep the directory each one expects.
  const cwd = scripts['test']?.startsWith('cd ../..') ? root : absolutePath
  const files = matchingTests(relativePath, filter).map((path) => join(root, path))
  return [...steps, { label: `${name} test ${filter}`, command: ['bun', 'test', ...files], cwd }]
}

function crateSteps(name: string, filter: string | undefined): Step[] {
  return [
    {
      label: `${name} cargo test${filter ? ` ${filter}` : ''}`,
      command: ['just', '_cargo-test', name, ...(filter ? [filter] : [])],
    },
  ]
}

function scriptsSteps(filter: string | undefined): Step[] {
  return [
    { label: 'scripts lint', command: ['bunx', 'biome', 'check', 'scripts'] },
    {
      label: `scripts test${filter ? ` ${filter}` : ''}`,
      command: [
        'bun',
        'test',
        '--timeout=30000', // as in test-packages.ts
        ...(filter ? matchingTests('scripts', filter) : ['scripts/']),
      ],
    },
  ]
}

const broker = 'harness/harness-broker'

// Advisory only. Foundry owns the HEAD comparisons, exclusions and live thresholds.
// An offline checkout must still run every ordinary gate, including broker tests.
async function brokerDiagnostics(env: NodeJS.ProcessEnv): Promise<void> {
  const prefix = `${LOG} escape-hatches`
  const run = (command: string[]) =>
    runBoundedStep({
      label: 'broker fixture diagnostics',
      command,
      cwd: root,
      env,
      timeoutMs: Math.min(stepTimeoutMs(), 20_000),
      logPrefix: LOG,
      capture: true,
    })
  try {
    // NUL records with renames disabled give one XY-prefixed path per entry.
    const git = await run([
      'git',
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--',
      broker,
    ])
    if (git.exitCode !== 0 || (git.output && !git.output.endsWith('\0')))
      throw new Error('cannot list broker changes')
    const paths = git.output
      .split('\0')
      .filter(Boolean)
      .map((record) => record.slice(3))
      .filter(
        (path) =>
          /\.[cm]?tsx?$/.test(path) && (path.startsWith(`${broker}/test/`) || isTestFile(path))
      )
    if (!paths.length) {
      console.log(`${prefix}: no changed broker TypeScript tests`)
      return
    }
    const tool = join(homedir(), '.local/bin/foundry-hatches')
    const result = await run([tool, '--base', 'HEAD', '--', ...paths])
    if (result.timedOut) throw new Error('foundry-hatches timed out')
    if (result.exitCode !== 0 && result.exitCode !== 2) {
      throw new Error(`${tool} failed to run (exit ${result.exitCode})`)
    }
    const { status, findings, reason } = JSON.parse(result.output)
    if (result.exitCode !== 0 || status === 'unavailable') {
      throw new Error(typeof reason === 'string' ? reason : 'Foundry check failed')
    }
    if (status === 'clean' && Array.isArray(findings) && findings.length === 0) {
      console.log(`${prefix}: no new findings in changed broker tests`)
      return
    }
    if (status !== 'findings' || !Array.isArray(findings) || !findings.length) {
      throw new Error('invalid Foundry response')
    }
    const messages = findings.map(({ path, line, class: rule, view, threshold }) => {
      if (
        !paths.includes(path) ||
        !Number.isSafeInteger(line) ||
        line < 1 ||
        typeof rule !== 'string' ||
        !rule ||
        !Number.isFinite(threshold) ||
        (view !== 'working' && view !== 'staged')
      ) {
        throw new Error('invalid Foundry finding')
      }
      return `${prefix} advisory: ${path}:${line} ${rule} (${view}, project limit ${threshold})`
    })
    for (const message of messages) console.warn(message)
  } catch (error) {
    console.warn(`${prefix} unavailable: ${error instanceof Error ? error.message : error}`)
  }
}

function stepsFor(modules: Module[]): Step[] {
  // The repo-script tests and raspd's end-to-end table load every built package.
  const needsFullBuild = modules.some(
    (module) => module.kind === 'scripts' || (module.kind === 'crate' && !module.filter)
  )
  const named = modules.flatMap((module) =>
    module.kind === 'package' ? [module.workspace.name] : []
  )
  const build: Step[] =
    needsFullBuild || named.length > 0
      ? [
          {
            label: 'build',
            command: ['bun', 'scripts/build-workspaces.ts', ...(needsFullBuild ? [] : named)],
          },
        ]
      : []
  return [
    ...build,
    {
      label: 'boundary checks',
      command: ['just', 'check'],
      ...(modules.some(
        (module) => module.kind === 'package' && module.workspace.relativePath === broker
      )
        ? { diagnostics: brokerDiagnostics }
        : {}),
    },
    ...modules.flatMap((module) => {
      if (module.kind === 'package') return packageSteps(module.workspace, module.filter)
      if (module.kind === 'crate') return crateSteps(module.name, module.filter)
      return scriptsSteps(module.filter)
    }),
  ]
}

async function runSteps(steps: Step[]): Promise<number> {
  const env = withScratchUsageMetrics(testGitGuardEnvironment())
  const timeoutMs = stepTimeoutMs()
  for (const { diagnostics, ...step } of steps) {
    const started = performance.now()
    await diagnostics?.(env)
    const { exitCode } = await runBoundedStep({
      cwd: root,
      ...step,
      env,
      timeoutMs,
      logPrefix: LOG,
    })
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    if (exitCode !== 0) {
      console.error(`${LOG} FAILED ${step.label}: exit ${exitCode} after ${seconds}s`)
      return exitCode
    }
    console.log(`${LOG} ${step.label} passed in ${seconds}s`)
  }
  return 0
}

const locked = process.argv[2] === '--locked'
const args = process.argv.slice(locked ? 3 : 2)
if (args.length === 0) refuse('name the module you changed; there is no default')
if (args.includes('all') && args.length > 1) refuse('`all` already covers every module')

const all = args[0] === 'all'
// Resolve everything before waiting for the lock, so a bad name fails at once.
const steps = all ? [] : stepsFor(args.map(parse))
if (locked) process.exit(await runSteps(steps))

const inner = all ? ['just', '_verify-steps'] : ['bun', 'scripts/verify.ts', '--locked', ...args]
const run = Bun.spawn(['bun', 'scripts/verify-run.ts', 'run', '--', ...inner], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => run.kill(signal))
}
process.exit(await run.exited)
