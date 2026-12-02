import type { ScopeRootGCResult } from 'spaces-config'

const [bun, asp, aspHome, ...args] = process.argv.slice(2)
const dryRun = args.includes('--dry-run')

function log(level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown>) {
  const stream = level === 'error' ? process.stderr : process.stdout
  stream.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level,
      component: 'codex-home-gc',
      event,
      data,
    })}\n`
  )
}

async function run(command: string[]) {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr: stderr.trimEnd(), exitCode }
}

async function capacity(phase: 'before' | 'after', path: string) {
  const { stdout, stderr, exitCode } = await run(['df', '-k', path])
  const availableKiB = stdout.split('\n')[1]?.match(/^.+?\s+\d+\s+\d+\s+(-?\d+)\s+\d+%/)?.[1]
  log(exitCode ? 'error' : 'info', 'capacity.measured', {
    phase,
    exitCode,
    availableBytes: availableKiB === undefined ? null : Number(availableKiB) * 1024,
    output: stdout.trimEnd(),
    ...(stderr && { message: stderr }),
  })
  return exitCode
}

function report(stdout: string) {
  const { decisions, ...summary } = JSON.parse(stdout) as ScopeRootGCResult
  let scannedHomeBytes = 0
  let selectedHomes = 0
  for (const decision of decisions) {
    const action = decision.retired
      ? 'retired'
      : decision.retire && dryRun
        ? 'would-retire'
        : 'keep'
    log(decision.error ? 'error' : 'info', 'home.decided', { action, ...decision })
    if (action !== 'keep') selectedHomes++
    scannedHomeBytes += decision.bytes
  }
  log(summary.errors ? 'error' : 'info', 'gc.reported', {
    ...summary,
    dryRun,
    scannedHomes: decisions.length,
    scannedHomeBytes,
    selectedHomes,
  })
}

async function main(): Promise<number> {
  if (!bun || !asp || !aspHome) throw new Error('Expected Bun, ASP CLI, and ASP home paths')
  const before = await capacity('before', aspHome)
  if (before) return before

  const { stdout, stderr, exitCode } = await run([
    bun,
    asp,
    'gc',
    '--scope-roots',
    '--asp-home',
    aspHome,
    '--json',
    ...args,
  ])
  if (stderr) log(exitCode ? 'error' : 'warn', 'gc.diagnostic', { message: stderr, exitCode })
  if (stdout || exitCode === 0) {
    try {
      report(stdout)
    } catch (error) {
      log('error', 'report.failed', { message: String(error), output: stdout.trimEnd() })
    }
  }
  const after = await capacity('after', aspHome)
  return after || exitCode
}

log('info', 'gc.started', { aspHome, dryRun })
let exitCode = 1
try {
  exitCode = await main()
} catch (error) {
  log('error', 'gc.failed', { message: String(error) })
}
log(exitCode ? 'error' : 'info', 'gc.exited', { exitCode })
process.exitCode = exitCode
