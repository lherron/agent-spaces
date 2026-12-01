import type { HrcptySpawnRequest } from '../../runtime/hrcpty'
import { buildAntigravityHookEnv } from '../antigravity-shared/hook-env'
import type { ChildProcessInvocationSpec, DriverContext } from '../driver'

export const ANTIGRAVITY_DRIVER_KIND = 'antigravity-cli-hrcpty'

export function buildAntigravityLaunch(
  spec: ChildProcessInvocationSpec,
  ctx: DriverContext,
  socketPath: string,
  size: { cols: number; rows: number }
): HrcptySpawnRequest {
  return {
    argv: [spec.process.command, ...spec.process.args],
    cwd: spec.process.cwd,
    env: buildAntigravityHookEnv(spec, ctx, socketPath),
    ...size,
  }
}
