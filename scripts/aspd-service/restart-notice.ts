import { spawnSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'

/**
 * Show the kernel's 5-second warning box on this machine's screen before aspd
 * goes down (Lance, 2027-01-01). Advisory: a missing command, a kernel without
 * `notice`, or a hang never stops the restart. Returns what happened.
 */
export function restartNotice(
  kernel = join(userInfo().homedir, '.local/bin/praesidium-kernel'),
  timeoutMs = 10_000
): string {
  const shown = spawnSync(kernel, ['notice', '--what', 'ASPD'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  if (shown.error) return `skipped: ${shown.error.message}`
  if (shown.status !== 0) return `skipped: ${shown.stderr.trim()}`
  return shown.stdout.trim()
}
