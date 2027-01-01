#!/usr/bin/env bun
/**
 * Isolated `aspd` service lifecycle (T-08539, docs/aspd.md).
 *
 * One explicit namespace root holds installed releases, the selected
 * (activated) release, the stable socket and daemon state. Installation
 * (`just install-asp-release … <ns>/releases`) never selects anything;
 * activation retires the running daemon, records the selection and starts the
 * selected release on the same socket, and is complete only when the new
 * daemon answers `aspc.hello` with the target identity.
 *
 * Workers are never touched: they are not children of this lifecycle.
 *
 * Supervision: by default `start` spawns a detached daemon. `supervise` hands
 * the service lifetime to launchd or systemd instead. The same lifecycle
 * verbs then drive the namespace's configured supervisor.
 *
 * Front door (T-11835, docs/aspd.md): a fronted
 * namespace runs raspd from the selected release on the public socket and Bun
 * aspd on `<run>/aspd-bun.sock`. The role is recorded in the service config,
 * so Bun's listen socket follows it; every verb (start, stop, restart,
 * activate, status) acts on both processes. `front-door-enable` and
 * `front-door-disable` switch the role; rollback is the disable.
 *
 * Sole (T-13018 section 4): raspd alone on the public socket, started without
 * `--upstream`; no Bun aspd process, job or socket belongs to the namespace.
 * `sole-enable` moves fronted to sole; `front-door-enable` moves sole back to
 * fronted, which is the rollback. Every other verb keeps the role it finds.
 *
 * This file holds the verbs, which pair the two roles; each role's lifecycle
 * lives in aspd-service/bun-aspd.ts and aspd-service/raspd.ts.
 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import {
  WORKER_POLICY_FILE,
  parseWorkerPolicy,
  readWorkerPolicy,
} from '../harness/aspc-facade/src/worker-policy.ts'
import { inspectRelease } from './asp-release/inspect.ts'
import {
  restartSupervisedBun,
  runningBun,
  startBun,
  stopBun,
  superviseBun,
} from './aspd-service/bun-aspd.ts'
import { prepareActivatedExecutables } from './aspd-service/daemon-launch.ts'
import { readback } from './aspd-service/daemon-process.ts'
import {
  ACTIVE_SCHEMA,
  type ActiveSelection,
  type NamespacePaths,
  type ServiceConfig,
  type ServiceRole,
  fail,
  initNamespace,
  namespacePaths,
  readJson,
  requireConfig,
  selectedRelease,
  serviceRole,
  setLogDir,
  writeJsonAtomic,
} from './aspd-service/namespace.ts'
import {
  assertSoleRelease,
  frontDoorStatus,
  raspdJob,
  runningRaspd,
  startRaspd,
  stopRaspd,
} from './aspd-service/raspd.ts'
import { supportsFixedExecutableReleaseRoot } from './aspd-service/release-compatibility.ts'
import { reclaimReleases } from './aspd-service/release-retention.ts'
import { restartNotice } from './aspd-service/restart-notice.ts'
import {
  jobName,
  jobPid,
  jobStatus,
  removeJob,
  supervisorJob,
  supervisorKind,
} from './aspd-service/supervisor.ts'
import { writeUnit } from './aspd-service/systemd.ts'

const RASPD_DEFAULT_NAME = { launchd: 'com.praesidium.raspd', systemd: 'praesidium-raspd.service' }
const BUN_FRONTED_SOCKET = 'aspd-bun.sock'

/** Start Bun aspd and, when fronted, raspd in front of it; sole starts raspd alone. */
async function start(p: NamespacePaths, config: ServiceConfig): Promise<Record<string, unknown>> {
  const role = serviceRole(config)
  if (role === 'sole') return { raspd: await startRaspd(p, config, selectedRelease(p)) }
  const bun = await startBun(p, config)
  if (role === 'direct') return bun
  return { bun, raspd: await startRaspd(p, config, selectedRelease(p)) }
}

/** Stop raspd (when fronted or sole) and then Bun aspd (when there is one). */
async function stop(p: NamespacePaths, config: ServiceConfig): Promise<Record<string, unknown>> {
  const role = serviceRole(config)
  if (role === 'direct') return stopBun(p, config)
  const raspd = await stopRaspd(p, config)
  if (role === 'sole') return { raspd }
  return { raspd, bun: await stopBun(p, config) }
}

/** Warn whoever is at the screen, for the machine's own aspd only, when it is up. */
async function warnBeforeRestart(p: NamespacePaths, config: ServiceConfig): Promise<void> {
  if (p.ns !== join(userInfo().homedir, 'praesidium', 'var', 'aspd')) return
  if ('unavailable' in (await readback(config.socketPath))) return
  process.stderr.write(`[aspd-service] restart notice ${restartNotice()}\n`)
}

/** A supervised direct namespace restarts through its supervisor. */
async function restart(p: NamespacePaths, config: ServiceConfig): Promise<Record<string, unknown>> {
  await warnBeforeRestart(p, config)
  const role = serviceRole(config)
  if (role === 'direct' && config.supervisor !== undefined) {
    return restartSupervisedBun(p, config, selectedRelease(p))
  }
  const jobs =
    config.supervisor?.kind === 'systemd'
      ? role === 'sole'
        ? [raspdJob(p, config)]
        : [config.supervisor, raspdJob(p, config)]
      : []
  const previousPids = jobs.map(jobPid)
  const stopped = await stop(p, config)
  const started = await start(p, config)
  for (const [index, job] of jobs.entries()) {
    const pid = jobPid(job)
    if (pid === undefined || pid === previousPids[index]) {
      fail(`systemd did not start a new process for ${jobName(job)}`)
    }
  }
  return { stop: stopped, start: started }
}

/** Hand the service lifetime to the platform's user supervisor. */
async function supervise(nsInput: string, name: string): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  const config = requireConfig(p)
  const previous = config.supervisor
  const kind = previous?.kind ?? supervisorKind()
  const supervisor = supervisorJob(
    kind,
    name,
    kind === 'launchd' ? p.launchScript : p.systemdScript
  )
  if (previous !== undefined && jobName(previous) !== jobName(supervisor)) {
    fail(`namespace is already supervised by ${jobName(previous)}`)
  }
  const supervised: ServiceConfig = { ...config, supervisor }
  if (
    kind === 'systemd' &&
    config.frontDoor !== undefined &&
    jobName(raspdJob(p, supervised)) === jobName(supervisor)
  ) {
    fail('Bun aspd and raspd require distinct systemd units')
  }
  // Register the inactive unit first. Activation supplies its release launch script.
  if (supervisor.kind === 'systemd' && !existsSync(p.active)) {
    writeUnit(supervisor)
    writeJsonAtomic(p.config, supervised)
    return { supervised: supervisor }
  }
  const active = selectedRelease(p)
  const retired =
    previous === undefined
      ? await stop(p, config)
      : { stopped: false, reason: 'already supervised' }
  const role = serviceRole(supervised)
  if (role === 'sole') {
    // The Bun job is only restored if front-door-enable brings Bun back.
    writeJsonAtomic(p.config, supervised)
    return {
      supervised: supervisor,
      retired,
      started: { raspd: await startRaspd(p, supervised, active) },
    }
  }
  const started = await superviseBun(p, supervised, active)
  if (role === 'direct') return { supervised: supervisor, retired, started }
  return {
    supervised: supervisor,
    retired,
    started: { bun: started, raspd: await startRaspd(p, supervised, active) },
  }
}

async function activate(nsInput: string, releaseId: string): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  const config = requireConfig(p)
  const releasePath = realpathSync(join(p.releases, releaseId))
  const inspection = inspectRelease(releasePath)
  readWorkerPolicy(p.ns)
  if (inspection.executableResolution.aspd?.embeddedIdentity !== true) {
    fail(`release ${releaseId} does not contain an identity-bound aspd`)
  }
  const role = serviceRole(config)
  const fronted = role !== 'direct'
  if (fronted && inspection.executableResolution.raspd === undefined) {
    fail(`namespace is ${role} and release ${releaseId} does not contain raspd`)
  }
  // Before anything stops: a sole namespace runs only a raspd that knows sole mode.
  if (role === 'sole') assertSoleRelease(inspection, releaseId)
  const previous = readJson<ActiveSelection>(p.active)
  const beganAt = new Date().toISOString()
  const useFixedExecutables = supportsFixedExecutableReleaseRoot(inspection)
  if (!useFixedExecutables) {
    appendFileSync(
      p.activations,
      `${JSON.stringify({
        event: 'stable-exec.legacy-fallback',
        message: 'release predates stable exec and runs from its release dir',
        releaseId,
        releasePath,
      })}\n`
    )
  }
  await warnBeforeRestart(p, config)
  // A fronted namespace retires raspd first and starts it last, on the newly
  // selected release, so it never fronts a Bun from another release.
  const raspdRetired = fronted ? await stopRaspd(p, config) : undefined
  // The supervisor holds the old daemon down while the selection changes.
  // Start regenerates the job for the new selection. Sole has no Bun job.
  const retired = role === 'sole' ? undefined : await stopBun(p, config)
  // Prepare fixed executables while both daemons are down, before either
  // launch script can pair a new release root with a stale executable.
  // The immutable release remains untouched for digest verification.
  const stableExecutables = prepareActivatedExecutables(
    p,
    { releasePath },
    {
      ...config,
      capabilities: inspection.capabilities,
    }
  )
  const selection: ActiveSelection = {
    schemaVersion: ACTIVE_SCHEMA,
    releaseId,
    releasePath,
    activatedAt: new Date().toISOString(),
    // Activating the selected release again must not make it its own rollback:
    // retention would then delete the real one.
    previousReleaseId:
      (previous?.releaseId === releaseId ? previous.previousReleaseId : previous?.releaseId) ??
      null,
  }
  writeJsonAtomic(p.active, selection)
  const started = role === 'sole' ? undefined : await startBun(p, config)
  const result = {
    activation: selection,
    role,
    beganAt,
    ...(role === 'sole' ? {} : { retired, started }),
    executableMode: useFixedExecutables ? 'fixed' : 'legacy-release',
    ...(stableExecutables !== undefined ? { stableExecutables } : {}),
    ...(fronted ? { raspdRetired, raspdStarted: await startRaspd(p, config, selection) } : {}),
    completedAt: new Date().toISOString(),
  }
  appendFileSync(p.activations, `${JSON.stringify(result)}\n`)
  return result
}

async function status(p: NamespacePaths, config: ServiceConfig): Promise<Record<string, unknown>> {
  const installed = existsSync(p.releases)
    ? readdirSync(p.releases)
        .filter((entry) => entry.startsWith('asp-'))
        .sort()
    : []
  const selected = readJson<ActiveSelection>(p.active) ?? null
  const role = serviceRole(config)
  const soleJob =
    role === 'sole' && config.supervisor !== undefined ? raspdJob(p, config) : undefined
  const supervisor = soleJob?.kind === 'systemd' ? soleJob : config.supervisor
  const running = (soleJob?.kind === 'systemd' ? runningRaspd(p) : runningBun(p)) ?? null
  const pid = supervisor === undefined ? null : (jobPid(supervisor) ?? null)
  const serving = await readback(config.socketPath)
  const servingReleaseId = 'unavailable' in serving ? null : (serving.release?.releaseId ?? null)
  return {
    namespace: p.ns,
    role,
    socketPath: config.socketPath,
    frontDoor: await frontDoorStatus(p, config),
    supervisor: supervisor === undefined ? null : jobStatus(supervisor),
    supervisorPid: soleJob?.kind === 'launchd' ? (jobPid(soleJob) ?? null) : pid,
    ...(supervisor?.kind !== 'systemd' ? { launchdPid: pid } : {}),
    installedReleases: installed,
    selectedRelease: selected,
    runningProcess: running,
    serving,
    runningEqualsSelected: servingReleaseId !== null && servingReleaseId === selected?.releaseId,
  }
}

/**
 * Put the namespace behind raspd: Bun moves to `<run>/aspd-bun.sock`, raspd
 * from the selected release takes the public socket. Requires a selected
 * release that contains raspd. From sole it is the rollback: Bun aspd comes
 * back on its socket and raspd restarts in front of it.
 */
async function frontDoorEnable(
  nsInput: string,
  labelInput: string | undefined
): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  const config = requireConfig(p)
  const role = serviceRole(config)
  if (role === 'sole') return soleToFronted(p, config, labelInput)
  if (role === 'fronted') fail('namespace is already fronted; see front-door-status')
  const active = selectedRelease(p)
  if (inspectRelease(active.releasePath).executableResolution.raspd === undefined) {
    fail(`selected release ${active.releaseId} does not contain raspd; install one that does`)
  }
  const kind = config.supervisor?.kind ?? supervisorKind()
  const label = jobName(
    supervisorJob(
      kind,
      labelInput ?? RASPD_DEFAULT_NAME[kind],
      kind === 'launchd' ? p.raspdLaunchScript : p.raspdSystemdScript
    )
  )
  if (
    kind === 'systemd' &&
    config.supervisor !== undefined &&
    label === jobName(config.supervisor)
  ) {
    fail('Bun aspd and raspd require distinct systemd units')
  }
  const beganAt = new Date().toISOString()
  const retired = await stopBun(p, config)
  const fronted: ServiceConfig = {
    ...config,
    frontDoor: { bunSocketPath: join(dirname(config.socketPath), BUN_FRONTED_SOCKET), label },
  }
  writeJsonAtomic(p.config, fronted)
  const started = await start(p, fronted)
  return { mode: 'fronted', beganAt, retired, started, status: await frontDoorStatus(p, fronted) }
}

/**
 * Sole to fronted: start Bun aspd from the active release on its socket (its
 * supervisor job back when supervised) while sole raspd still serves, then
 * restart raspd with `--upstream`.
 */
async function soleToFronted(
  p: NamespacePaths,
  config: ServiceConfig,
  labelInput: string | undefined
): Promise<Record<string, unknown>> {
  const front = config.frontDoor as NonNullable<ServiceConfig['frontDoor']>
  if (labelInput !== undefined) {
    const name =
      config.supervisor?.kind === 'systemd'
        ? jobName(supervisorJob('systemd', labelInput, p.raspdSystemdScript))
        : labelInput
    if (name !== front.label) {
      fail(`namespace is sole with raspd label ${front.label}; front-door-enable keeps it`)
    }
  }
  const active = selectedRelease(p)
  const beganAt = new Date().toISOString()
  const { sole: _sole, ...frontDoor } = front
  const fronted: ServiceConfig = { ...config, frontDoor }
  // Bun comes up first, so the config never names a fronted role with no Bun
  // behind it; startRaspd then restarts the sole raspd with `--upstream`.
  const bun = await startBun(p, fronted)
  writeJsonAtomic(p.config, fronted)
  const raspd = await startRaspd(p, fronted, active)
  const status = await frontDoorStatus(p, fronted)
  if (status['bunAnswering'] !== true)
    fail(`Bun aspd does not answer on ${frontDoor.bunSocketPath}`)
  return { mode: 'fronted', from: 'sole', beganAt, started: { bun, raspd }, status }
}

/**
 * Fronted to sole (T-13018 section 4): retire Bun aspd (socket, and under
 * supervision its job definition) and restart raspd without `--upstream`.
 * Refuses, before stopping anything, a release whose raspd predates sole.
 */
async function soleEnable(nsInput: string): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  const config = requireConfig(p)
  const role = serviceRole(config)
  if (role === 'sole') fail('namespace is already sole; see front-door-status')
  if (role === 'direct')
    fail('namespace is direct; run front-door-enable first, sole is entered from fronted')
  const front = config.frontDoor as NonNullable<ServiceConfig['frontDoor']>
  const active = selectedRelease(p)
  const inspection = inspectRelease(active.releasePath)
  if (inspection.executableResolution.raspd === undefined) {
    fail(`selected release ${active.releaseId} does not contain raspd`)
  }
  assertSoleRelease(inspection, active.releaseId)
  const beganAt = new Date().toISOString()
  const raspdRetired = await stopRaspd(p, config)
  const bunRetired = await stopBun(p, config)
  rmSync(front.bunSocketPath, { force: true })
  if (config.supervisor !== undefined) removeJob(config.supervisor)
  const sole: ServiceConfig = { ...config, frontDoor: { ...front, sole: true } }
  writeJsonAtomic(p.config, sole)
  const started = await startRaspd(p, sole, active)
  const status = await frontDoorStatus(p, sole)
  if (runningBun(p) !== undefined) fail('a Bun aspd process still belongs to the namespace')
  if (status['bunSocketExists'] === true) fail(`${front.bunSocketPath} still exists`)
  if (status['bunJobLoaded'] === true)
    fail(`the Bun aspd ${config.supervisor?.kind} job is still loaded`)
  return {
    mode: 'sole',
    beganAt,
    retired: { raspd: raspdRetired, bun: bunRetired },
    started,
    status,
  }
}

/** Take the namespace out of front-door mode: raspd stops, Bun takes the public socket back. */
async function frontDoorDisable(nsInput: string): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  const config = requireConfig(p)
  const role: ServiceRole = serviceRole(config)
  if (role === 'sole') {
    fail('namespace is sole; run front-door-enable first, then front-door-disable')
  }
  if (role === 'direct') fail('namespace is not fronted')
  const beganAt = new Date().toISOString()
  const raspd = await stopRaspd(p, config)
  if (config.supervisor !== undefined) {
    removeJob(raspdJob(p, config))
  }
  const bun = await stopBun(p, config)
  const { frontDoor: _removed, ...direct } = config
  writeJsonAtomic(p.config, direct)
  const started = await startBun(p, direct)
  const status = await frontDoorStatus(p, direct)
  if (status['publicFrontDoor'] !== null) fail('the public socket still answers as raspd')
  return { mode: 'direct', beganAt, retired: { raspd, bun }, started, status }
}

/** A verb over the namespace as it is configured now. */
async function configured(
  nsInput: string,
  verb: (p: NamespacePaths, config: ServiceConfig) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const p = namespacePaths(nsInput)
  return verb(p, requireConfig(p))
}

export async function main(args: string[]): Promise<void> {
  const [command, ns, arg] = args
  if (ns === undefined) {
    fail(
      'usage: <init|start|stop|restart|activate|supervise|log-dir|status|front-door-enable|front-door-disable|front-door-status|sole-enable|worker-policy> <namespace> [arg]'
    )
  }
  let result: unknown
  switch (command) {
    case 'init':
      result = initNamespace(ns, arg)
      break
    case 'start':
      result = await configured(ns, start)
      break
    case 'stop':
      result = await configured(ns, stop)
      break
    case 'restart':
      result = await configured(ns, restart)
      break
    case 'supervise':
      if (arg === undefined) fail('supervise requires a launchd label or systemd service unit')
      result = await supervise(ns, arg)
      break
    case 'log-dir':
      if (arg === undefined) fail('log-dir requires an absolute directory')
      result = setLogDir(ns, arg)
      break
    case 'activate':
      if (arg === undefined) fail('activate requires a release id')
      result = await activate(ns, arg)
      break
    case 'worker-policy': {
      const p = namespacePaths(ns)
      requireConfig(p)
      if (arg === undefined) {
        result = readWorkerPolicy(p.ns)
        break
      }
      const policy = parseWorkerPolicy(readFileSync(arg, 'utf8'))
      const path = join(p.ns, WORKER_POLICY_FILE)
      const staged = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(staged, `${JSON.stringify(policy, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
        renameSync(staged, path)
      } finally {
        rmSync(staged, { force: true })
      }
      result = policy
      break
    }
    case 'status':
      result = await configured(ns, status)
      break
    case 'front-door-enable':
      result = await frontDoorEnable(ns, arg)
      break
    case 'front-door-disable':
      result = await frontDoorDisable(ns)
      break
    case 'front-door-status':
      result = await configured(ns, frontDoorStatus)
      break
    case 'sole-enable':
      result = await soleEnable(ns)
      break
    default:
      fail(`unknown command: ${command}`)
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (command === 'activate') await reclaimReleases(ns)
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
