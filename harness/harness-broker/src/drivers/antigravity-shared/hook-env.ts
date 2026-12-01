import { buildProcessEnv } from '../../runtime/env'
import type { ChildProcessInvocationSpec, DriverContext } from '../driver'

export const ANTIGRAVITY_HOOK_GENERATION = 1

export function buildAntigravityHookEnv(
  spec: ChildProcessInvocationSpec,
  ctx: DriverContext,
  socketPath: string
): Record<string, string> {
  const runtimeId = spec.correlation?.['runtimeId']
  const env = buildProcessEnv({
    lockedEnv: spec.process.lockedEnv,
    dispatchEnv: ctx.dispatchEnv,
    pathPrepend: spec.process.pathPrepend,
  })
  return {
    ...env,
    HARNESS_BROKER_INVOCATION_ID: ctx.invocationId,
    HARNESS_BROKER_HOOK_GENERATION: String(ANTIGRAVITY_HOOK_GENERATION),
    HARNESS_BROKER_CALLBACK_SOCKET: socketPath,
    ...(runtimeId === undefined ? {} : { HARNESS_BROKER_RUNTIME_ID: runtimeId }),
  } as Record<string, string>
}
