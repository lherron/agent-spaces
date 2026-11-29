/** Select the configured user supervisor without changing the lifecycle verbs. */
import { rmSync } from 'node:fs'
import * as launchd from './launchd.ts'
import { type Supervisor, fail } from './namespace.ts'
import * as systemd from './systemd.ts'

export function supervisorKind(): Supervisor['kind'] {
  if (process.platform === 'darwin') return 'launchd'
  if (process.platform === 'linux') return 'systemd'
  return fail(`no user supervisor on ${process.platform}`)
}

export function supervisorJob(kind: Supervisor['kind'], name: string, script: string): Supervisor {
  if (kind === 'systemd') return systemd.systemdUnit(name, script)
  launchd.assertLaunchdLabel(name)
  return launchd.launchAgentJob(name, script)
}

export function jobName(job: Supervisor): string {
  return job.kind === 'launchd' ? job.label : job.unit
}

export function jobLoaded(job: Supervisor): boolean {
  return job.kind === 'launchd' ? launchd.launchdLoaded(job.label) : systemd.loaded(job)
}

export function jobPid(job: Supervisor): number | undefined {
  return job.kind === 'launchd'
    ? launchd.launchdPid(job.label)
    : systemd.loaded(job)
      ? systemd.pid(job)
      : undefined
}

export function jobStatus(job: Supervisor) {
  return { ...job, enabled: job.kind === 'systemd' ? systemd.enabled(job) : null }
}

export function jobPidFields(job: Supervisor, pid = jobPid(job)) {
  return {
    supervisorPid: pid ?? null,
    ...(job.kind === 'launchd' ? { launchdPid: pid ?? null } : {}),
  }
}

export async function startJob(job: Supervisor, logPath: string, replace = false): Promise<void> {
  if (job.kind === 'launchd') await launchd.startJob(job, logPath, replace)
  else systemd.startJob(job, replace)
}

export async function stopJob(job: Supervisor, pid: number | undefined): Promise<void> {
  if (job.kind === 'launchd') await launchd.stopJob(job, pid)
  else systemd.stopJob(job)
}

export async function restartJob(job: Supervisor, pid: number | undefined): Promise<void> {
  if (job.kind === 'launchd') await launchd.restartJob(job, pid)
  else systemd.restartJob(job)
}

export function removeJob(job: Supervisor): void {
  if (job.kind === 'launchd') rmSync(job.plistPath, { force: true })
  else systemd.removeJob(job)
}
