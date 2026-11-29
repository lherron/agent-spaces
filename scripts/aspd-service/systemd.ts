/** Per-user systemd units for the aspd lifecycle. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { RETIRE_TIMEOUT_MS } from './daemon-process.ts'
import { type SystemdSupervisor, fail } from './namespace.ts'

export function systemdUnit(name: string, launchScript: string): SystemdSupervisor {
  const unit = name.endsWith('.service') ? name : `${name}.service`
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\.service$/.test(unit) || unit.length > 255) {
    fail(`invalid systemd service unit: ${name}`)
  }
  const home = process.env.HOME ?? fail('HOME is required to place the systemd unit')
  return { kind: 'systemd', unit, unitPath: join(home, '.config/systemd/user', unit), launchScript }
}

function systemctl(args: string[], acceptedStates: readonly string[] = []): string {
  const result = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' })
  const output = result.stdout.trim()
  if (result.status === 0 || (result.status !== null && acceptedStates.includes(output))) {
    return output
  }
  fail(
    `systemctl --user ${args.join(' ')} failed: ${result.error?.message ?? (result.stderr || result.stdout).trim()}`
  )
}

export function loaded(job: SystemdSupervisor): boolean {
  return (
    systemctl(['show', '--property=LoadState', '--value', job.unit], ['not-found']) !== 'not-found'
  )
}

export function pid(job: SystemdSupervisor): number | undefined {
  const mainPid = Number(systemctl(['show', '--property=MainPID', '--value', job.unit]))
  return mainPid > 0 ? mainPid : undefined
}

/** Whether the unit is persistently enabled for the user manager's default target. */
export function enabled(job: SystemdSupervisor): boolean {
  const state = systemctl(
    ['is-enabled', job.unit],
    ['disabled', 'masked', 'masked-runtime', 'linked', 'linked-runtime', 'bad', 'not-found']
  )
  return state === 'enabled'
}

export function writeUnit(job: SystemdSupervisor): void {
  // Escape unit specifiers and disable systemd's environment substitution.
  const script = JSON.stringify(job.launchScript.replaceAll('%', '%%'))
  mkdirSync(dirname(job.unitPath), { recursive: true })
  const temporary = `${job.unitPath}.tmp-${process.pid}`
  writeFileSync(
    temporary,
    `[Service]
Type=exec
ExecCondition=:/usr/bin/test -x ${script}
ExecStart=:/bin/sh ${script}
Restart=always
RestartSec=1s
TimeoutStopSec=${Math.ceil(RETIRE_TIMEOUT_MS / 1000)}s

[Install]
WantedBy=default.target
`
  )
  renameSync(temporary, job.unitPath)
  systemctl(['enable', '--no-reload', job.unit])
  systemctl(['daemon-reload'])
}

export function startJob(job: SystemdSupervisor, replace: boolean): void {
  if (replace) stopJob(job)
  writeUnit(job)
  systemctl(['start', job.unit])
}

export function stopJob(job: SystemdSupervisor): void {
  if (loaded(job)) systemctl(['stop', job.unit])
}

export function restartJob(job: SystemdSupervisor): void {
  writeUnit(job)
  systemctl(['restart', job.unit])
}

export function removeJob(job: SystemdSupervisor): void {
  if (existsSync(job.unitPath)) systemctl(['disable', '--no-reload', job.unit])
  rmSync(job.unitPath, { force: true })
  systemctl(['daemon-reload'])
}
