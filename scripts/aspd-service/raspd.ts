/**
 * The front door (T-11835, docs/aspd.md): raspd from
 * the selected release on the public socket, forwarding to Bun aspd on
 * `<run>/aspd-bun.sock`, or alone without `--upstream` in a sole namespace
 * (T-13018). Detached, or its own user supervisor job when supervised.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { inspectRelease } from '../asp-release/inspect.ts'
import { fixedExecutablePath, renderLaunchScript, writeLaunchScript } from './daemon-launch.ts'
import {
  awaitFrontDoor,
  awaitPidExit,
  pidAlive,
  runningProcess,
  spawnDetached,
  versionOf,
} from './daemon-process.ts'
import {
  type ActiveSelection,
  type FrontDoor,
  type NamespacePaths,
  type RunningRecord,
  type ServiceConfig,
  type Supervisor,
  fail,
  serviceEnv,
  serviceLogPaths,
  serviceRole,
  writeJsonAtomic,
} from './namespace.ts'
import { supportsFixedExecutableReleaseRoot, supportsRaspdSole } from './release-compatibility.ts'
import {
  jobLoaded,
  jobPid,
  jobPidFields,
  jobStatus,
  startJob,
  stopJob,
  supervisorJob,
} from './supervisor.ts'

/** The raspd process recorded for this namespace, if it is still raspd from that release. */
export function runningRaspd(p: NamespacePaths): RunningRecord | undefined {
  return runningProcess(p.raspdRunning, 'raspd')
}

/** raspd's job in a supervised, fronted or sole namespace. */
export function raspdJob(p: NamespacePaths, config: ServiceConfig): Supervisor {
  const kind = config.supervisor?.kind ?? fail('namespace is not supervised')
  const front = config.frontDoor ?? fail('namespace has no front door')
  return supervisorJob(
    kind,
    front.label,
    kind === 'launchd' ? p.raspdLaunchScript : p.raspdSystemdScript
  )
}

/**
 * Refuse a release whose raspd predates sole mode. Such a raspd reads a
 * missing `--upstream` as `<run>/aspd-bun.sock`, so it must never be started
 * in a sole namespace. Callers check before they stop anything.
 */
export function assertSoleRelease(
  inspection: { capabilities?: readonly string[] | undefined },
  releaseId: string
): void {
  if (!supportsRaspdSole(inspection)) {
    fail(
      `release ${releaseId} predates raspd sole mode (no raspd.sole/v1 capability); a sole namespace cannot run it`
    )
  }
}

/** Start raspd from `active` on the public socket: in front of Bun's socket, or alone when sole. */
export async function startRaspd(
  p: NamespacePaths,
  config: ServiceConfig,
  active: ActiveSelection
): Promise<Record<string, unknown>> {
  const front = config.frontDoor as FrontDoor
  const sole = serviceRole(config) === 'sole'
  const role = sole ? 'sole' : 'front'
  const supervisor = config.supervisor === undefined ? undefined : raspdJob(p, config)
  const existing = runningRaspd(p)
  if (existing !== undefined && existing.releaseId === active.releaseId) {
    // The same release in the other role (front-door-enable from sole) restarts.
    const serving = await versionOf(config.socketPath)
    const servingRole = (serving?.['frontDoor'] as { role?: unknown } | undefined)?.role ?? 'front'
    if (
      servingRole === role &&
      (supervisor?.kind !== 'systemd' ||
        (serving !== undefined && jobPid(supervisor) === existing.pid))
    ) {
      return { alreadyRunning: existing, serving }
    }
  }
  if (existing !== undefined) await stopRaspd(p, config)
  const inspection = inspectRelease(active.releasePath)
  const raspd = inspection.executableResolution.raspd
  if (raspd === undefined) fail(`release ${active.releaseId} does not contain raspd`)
  if (sole) assertSoleRelease(inspection, active.releaseId)
  const useFixedExecutable = supportsFixedExecutableReleaseRoot(inspection)
  const logs = serviceLogPaths(p.ns, config)
  mkdirSync(logs.dir, { recursive: true, mode: 0o700 })
  const args = sole ? [] : ['--upstream', front.bunSocketPath]
  // Only the account's system namespace owns the default Cardo registry.
  // Both detached and supervised launches use this argument list.
  if (p.ns !== join(userInfo().homedir, 'praesidium', 'var', 'aspd')) {
    args.push('--kernel-root', join(p.ns, 'kernel'))
  }
  if (config.wrkqEndpoint !== undefined) args.push('--wrkq-endpoint', config.wrkqEndpoint)

  if (supervisor !== undefined) {
    writeLaunchScript(
      supervisor,
      renderLaunchScript({
        ns: p.ns,
        socketPath: config.socketPath,
        releaseId: active.releaseId,
        releasePath: active.releasePath,
        executablePath: useFixedExecutable ? fixedExecutablePath(p, 'raspd') : raspd.launcher,
        explicitReleaseRoot: useFixedExecutable,
        env: serviceEnv(config),
        logPath: logs.raspdSupervisor,
        requestLogPath: logs.raspdRequest,
        program: 'raspd',
        extraArgs: args,
      })
    )
    await startJob(supervisor, logs.raspdSupervisor, true)
    const serving = await awaitFrontDoor(config.socketPath, active.releaseId, role)
    return { supervisor, ...jobPidFields(supervisor), serving }
  }

  const startedAt = new Date().toISOString()
  const pid = spawnDetached(
    'raspd',
    useFixedExecutable ? fixedExecutablePath(p, 'raspd') : raspd.launcher,
    [
      'serve',
      '--socket',
      config.socketPath,
      ...(useFixedExecutable ? ['--release-root', active.releasePath] : []),
      ...args,
      '--log',
      logs.raspdRequest,
    ],
    { cwd: p.ns, env: serviceEnv(config), logPath: logs.raspdSupervisor }
  )
  const record: RunningRecord = {
    pid,
    releaseId: active.releaseId,
    releasePath: active.releasePath,
    ...(useFixedExecutable ? { executablePath: fixedExecutablePath(p, 'raspd') } : {}),
    startedAt,
    logPath: logs.raspdSupervisor,
  }
  writeJsonAtomic(p.raspdRunning, record)
  const serving = await awaitFrontDoor(config.socketPath, active.releaseId, role, () => {
    if (!pidAlive(pid)) fail(`raspd did not become ready; see ${logs.raspdSupervisor}`)
  })
  return { started: record, serving, readyAt: new Date().toISOString() }
}

/** Retire raspd (SIGTERM drains it) and wait for it to exit. */
export async function stopRaspd(
  p: NamespacePaths,
  config: ServiceConfig
): Promise<Record<string, unknown>> {
  const signalledAt = new Date().toISOString()
  if (config.supervisor !== undefined && config.frontDoor !== undefined) {
    const supervisor = raspdJob(p, config)
    const pid = jobPid(supervisor)
    await stopJob(supervisor, pid)
    rmSync(p.raspdRunning, { force: true })
    return { stopped: pid !== undefined, supervisor, pid: pid ?? null, signalledAt }
  }
  const record = runningRaspd(p)
  if (record === undefined) {
    rmSync(p.raspdRunning, { force: true })
    return { stopped: false, reason: 'not running' }
  }
  process.kill(record.pid, 'SIGTERM')
  await awaitPidExit(record.pid)
  rmSync(p.raspdRunning, { force: true })
  return { stopped: true, pid: record.pid, signalledAt, exitedAt: new Date().toISOString() }
}

/** Which process answers each socket, direct, fronted or sole. */
export async function frontDoorStatus(
  p: NamespacePaths,
  config: ServiceConfig
): Promise<Record<string, unknown>> {
  const publicVersion = await versionOf(config.socketPath)
  const front = publicVersion?.['frontDoor'] ?? null
  const role = serviceRole(config)
  if (config.frontDoor === undefined) {
    return { mode: role, bunSocket: config.socketPath, publicFrontDoor: front }
  }
  const supervisor = config.supervisor === undefined ? undefined : raspdJob(p, config)
  const pid = supervisor === undefined ? null : (jobPid(supervisor) ?? null)
  const supervisorFields =
    supervisor?.kind === 'systemd'
      ? { raspdSupervisor: jobStatus(supervisor), raspdSupervisorPid: pid }
      : { raspdLaunchdPid: pid }
  if (role === 'sole') {
    return {
      mode: role,
      publicSocket: config.socketPath,
      raspd: runningRaspd(p) ?? null,
      ...supervisorFields,
      publicFrontDoor: front,
      publicRelease: publicVersion?.['release'] ?? null,
      bunSocketExists: existsSync(config.frontDoor.bunSocketPath),
      bunJobLoaded: config.supervisor !== undefined ? jobLoaded(config.supervisor) : null,
    }
  }
  const bunVersion = await versionOf(config.frontDoor.bunSocketPath)
  return {
    mode: role,
    publicSocket: config.socketPath,
    bunSocket: config.frontDoor.bunSocketPath,
    raspd: runningRaspd(p) ?? null,
    ...supervisorFields,
    publicFrontDoor: front,
    publicRelease: publicVersion?.['release'] ?? null,
    bunAnswering: bunVersion !== undefined,
    bunRelease: bunVersion?.['release'] ?? null,
  }
}
