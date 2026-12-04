/**
 * Bun aspd's lifecycle on its socket (the public one, or the private one
 * behind raspd): a detached daemon by default, or the one process of a
 * per-user supervisor job once the namespace is supervised.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { inspectRelease } from '../asp-release/inspect.ts'
import { fixedExecutablePath, renderLaunchScript, writeLaunchScript } from './daemon-launch.ts'
import {
  RETIRE_TIMEOUT_MS,
  awaitServing,
  pidAlive,
  readback,
  runningProcess,
  spawnDetached,
} from './daemon-process.ts'
import { writeLaunchdPlist } from './launchd.ts'
import {
  type ActiveSelection,
  type NamespacePaths,
  type RunningRecord,
  type ServiceConfig,
  type Supervisor,
  bunSocketPath,
  fail,
  selectedRelease,
  serviceEnv,
  serviceLogPaths,
  writeJsonAtomic,
} from './namespace.ts'
import { supportsFixedExecutableReleaseRoot } from './release-compatibility.ts'
import { jobLoaded, jobPid, jobPidFields, restartJob, startJob, stopJob } from './supervisor.ts'

/** A pid counts as our daemon only if it is still executing the recorded release. */
export function runningBun(p: NamespacePaths): RunningRecord | undefined {
  return runningProcess(p.running, 'aspd')
}

/** Start (or confirm) Bun aspd on the selected release. */
export async function startBun(
  p: NamespacePaths,
  config: ServiceConfig
): Promise<Record<string, unknown>> {
  const active = selectedRelease(p)
  const existing = runningBun(p)
  if (
    existing !== undefined &&
    (config.supervisor?.kind !== 'systemd' || jobPid(config.supervisor) === existing.pid)
  ) {
    if (existing.releaseId !== active.releaseId) {
      fail(
        `running ${existing.releaseId} differs from selected ${active.releaseId}; activate instead`
      )
    }
    return { alreadyRunning: existing, serving: await readback(bunSocketPath(config)) }
  }
  const inspection = inspectRelease(active.releasePath)
  const aspd = inspection.executableResolution.aspd
  if (aspd === undefined || !aspd.embeddedIdentity) {
    fail(`release ${active.releaseId} does not contain an identity-bound aspd`)
  }
  const useFixedExecutable = supportsFixedExecutableReleaseRoot(inspection)

  if (config.supervisor !== undefined) return startSupervised(p, config, active)
  const env = serviceEnv(config)
  const startedAt = new Date().toISOString()
  const logDir = serviceLogPaths(p.ns, config).dir
  mkdirSync(logDir, { recursive: true, mode: 0o700 })
  const logPath = join(logDir, `aspd-${active.releaseId}-${startedAt.replace(/[:.]/g, '')}.log`)
  const pid = spawnDetached(
    'aspd',
    useFixedExecutable ? fixedExecutablePath(p, 'aspd') : aspd.launcher,
    [
      'serve',
      '--socket',
      bunSocketPath(config),
      ...(useFixedExecutable ? ['--release-root', active.releasePath] : []),
    ],
    { cwd: p.ns, env, logPath }
  )
  const record: RunningRecord = {
    pid,
    releaseId: active.releaseId,
    releasePath: active.releasePath,
    ...(useFixedExecutable ? { executablePath: fixedExecutablePath(p, 'aspd') } : {}),
    startedAt,
    logPath,
  }
  writeJsonAtomic(p.running, record)

  const serving = await awaitServing(bunSocketPath(config), active.releaseId, () => {
    if (!pidAlive(pid)) fail(`aspd did not become ready; see ${logPath}`)
  })
  return { started: record, serving, readyAt: new Date().toISOString() }
}

/** Retire Bun aspd: SIGTERM drains it, SIGKILL after the retire budget. */
export async function stopBun(
  p: NamespacePaths,
  config: ServiceConfig
): Promise<Record<string, unknown>> {
  if (config.supervisor !== undefined) return stopSupervised(p, config)
  const record = runningBun(p)
  if (record === undefined) {
    rmSync(p.running, { force: true })
    return { stopped: false, reason: 'not running' }
  }
  const signalledAt = new Date().toISOString()
  process.kill(record.pid, 'SIGTERM')
  const deadline = Date.now() + RETIRE_TIMEOUT_MS
  let forced = false
  while (pidAlive(record.pid)) {
    if (Date.now() > deadline) {
      process.kill(record.pid, 'SIGKILL')
      forced = true
    }
    await Bun.sleep(50)
  }
  rmSync(p.running, { force: true })
  return {
    stopped: true,
    releaseId: record.releaseId,
    pid: record.pid,
    signalledAt,
    exitedAt: new Date().toISOString(),
    forced,
    socketAfterStop: await readback(bunSocketPath(config)),
  }
}

/**
 * Write the job, record it in the config, then start it: the namespace now
 * belongs to the user supervisor. The caller has already retired any unsupervised daemon.
 */
export async function superviseBun(
  p: NamespacePaths,
  supervised: ServiceConfig,
  active: ActiveSelection
): Promise<Record<string, unknown>> {
  const supervisor = supervised.supervisor ?? fail('namespace is not supervised')
  if (supervisor.kind === 'launchd') {
    writeBunLaunchScript(p, supervised, active, supervisor)
    writeLaunchdPlist(supervisor, serviceLogPaths(p.ns, supervised).supervisor)
  }
  writeJsonAtomic(p.config, supervised)
  return startSupervised(p, supervised, active)
}

/** Regenerate the launch script for the current selection. */
function writeBunLaunchScript(
  p: NamespacePaths,
  config: ServiceConfig,
  active: ActiveSelection,
  supervisor: Supervisor
): void {
  const inspection = inspectRelease(active.releasePath)
  const aspd = inspection.executableResolution.aspd
  if (aspd === undefined) fail(`release ${active.releaseId} does not contain aspd`)
  const useFixedExecutable = supportsFixedExecutableReleaseRoot(inspection)
  const logs = serviceLogPaths(p.ns, config)
  mkdirSync(logs.dir, { recursive: true, mode: 0o700 })
  writeLaunchScript(
    supervisor,
    renderLaunchScript({
      ns: p.ns,
      socketPath: bunSocketPath(config),
      releaseId: active.releaseId,
      releasePath: active.releasePath,
      executablePath: useFixedExecutable ? fixedExecutablePath(p, 'aspd') : aspd.launcher,
      explicitReleaseRoot: useFixedExecutable,
      env: serviceEnv(config),
      logPath: logs.supervisor,
      requestLogPath: logs.request,
    })
  )
}

/** Start (or confirm) the supervised daemon on the current selection. */
async function startSupervised(
  p: NamespacePaths,
  config: ServiceConfig,
  active: ActiveSelection
): Promise<Record<string, unknown>> {
  const supervisor = config.supervisor ?? fail('namespace is not supervised')
  writeBunLaunchScript(p, config, active, supervisor)
  await startJob(supervisor, serviceLogPaths(p.ns, config).supervisor)
  const serving = await awaitServing(bunSocketPath(config), active.releaseId)
  return {
    supervisor,
    ...jobPidFields(supervisor),
    running: runningBun(p) ?? null,
    serving,
    readyAt: new Date().toISOString(),
  }
}

/** Retire the supervised daemon and start the current selection through its supervisor. */
export async function restartSupervisedBun(
  p: NamespacePaths,
  config: ServiceConfig,
  active: ActiveSelection
): Promise<Record<string, unknown>> {
  const supervisor = config.supervisor ?? fail('namespace is not supervised')
  const previousPid = jobPid(supervisor)
  if (previousPid === undefined && supervisor.kind === 'launchd' && !jobLoaded(supervisor)) {
    return startSupervised(p, config, active)
  }
  writeBunLaunchScript(p, config, active, supervisor)
  const signalledAt = new Date().toISOString()
  await restartJob(supervisor, previousPid)
  const retiredAt = new Date().toISOString()
  const serving = await awaitServing(bunSocketPath(config), active.releaseId)
  const pid = jobPid(supervisor)
  if (pid === undefined || pid === previousPid)
    fail(`${supervisor.kind} did not start a new aspd process`)
  return {
    supervisor,
    previousPid: previousPid ?? null,
    signalledAt,
    retiredAt,
    ...jobPidFields(supervisor, pid),
    running: runningBun(p) ?? null,
    serving,
    readyAt: new Date().toISOString(),
  }
}

async function stopSupervised(
  p: NamespacePaths,
  config: ServiceConfig
): Promise<Record<string, unknown>> {
  const supervisor = config.supervisor ?? fail('namespace is not supervised')
  const pid = jobPid(supervisor)
  const signalledAt = new Date().toISOString()
  await stopJob(supervisor, pid)
  rmSync(p.running, { force: true })
  return {
    stopped: pid !== undefined,
    supervisor,
    pid: pid ?? null,
    signalledAt,
    exitedAt: new Date().toISOString(),
    socketAfterStop: await readback(bunSocketPath(config)),
  }
}
