import { spawnSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'

/**
 * Ask the kernel to show its 5-second warning inside Lance's open Runewright
 * game before aspd goes down (Lance, 2027-01-01); with no game open it answers
 * at once. Advisory: a missing command, an error or a hang never stops the
 * restart. Returns what happened.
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
