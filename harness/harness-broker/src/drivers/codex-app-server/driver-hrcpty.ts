import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { InvocationRuntimeContext } from 'spaces-harness-broker-protocol'
import { BrokerErrorCode } from 'spaces-harness-broker-protocol'
import { BrokerError } from '../../errors'
import { type HrcptyEvent, HrcptyPtyController, HrcptyRpcError } from '../../runtime/hrcpty'
import { terminateProcess } from '../../runtime/signals'
import { buildTmuxLaunchArtifactEnv } from '../../runtime/tmux-launch-exec'
import type { ChildProcessInvocationSpec, DriverContext } from '../driver'
import { buildCodexTuiWrapperArgvPrefix, codexTuiModelArgs } from './codex-tui-wrapper'
import type { CodexDriverEvents } from './driver-events'
import type { CodexAppServerDriverOptions, CodexDriverState } from './driver-state'

export function stopGraceMs(spec: {
  process: { limits?: { stopGraceMs?: number | undefined } | undefined }
}): number {
  return spec.process.limits?.stopGraceMs ?? 1000
}

export type HrcptyLease = Extract<
  NonNullable<InvocationRuntimeContext['terminalSurface']>,
  { kind: 'hrcpty' }
>

/** The hrc-owned hrcpty lease this dispatch carries, if any (the seam `claude-code-hrcpty` keys on). */
export function hrcptyLeaseOf(ctx: DriverContext): HrcptyLease | undefined {
  const lease = ctx.runtime?.terminalSurface
  return lease?.kind === 'hrcpty' && lease.ownership === 'hrc' ? lease : undefined
}

/**
 * Fail the start at once when the app-server can't be spawned, instead of
 * waiting out the socket. Bun blames the executable when the cwd is missing, so
 * name the path that really is.
 */
async function appServerSpawned(
  proc: ChildProcess,
  { command, cwd }: { command: string; cwd: string }
): Promise<void> {
  try {
    await once(proc, 'spawn')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const reason = existsSync(cwd)
      ? error instanceof Error
        ? error.message
        : String(error)
      : `working directory does not exist: ${cwd}`
    throw new BrokerError(
      BrokerErrorCode.HarnessError,
      `Codex app-server could not start: ${reason}`,
      { code, command, cwd }
    )
  }
}

/**
 * codex-hrcpty seat bring-up (T-12162 §4.1, §4.2 steps 1-3). The broker owns
 * the app-server: it spawns `codex app-server --listen unix://…` in its own
 * process group with the hook env, so hrc-pty's group signal on any broker
 * exit takes the app-server with it. hrc-pty starts with no child; the stock
 * remote TUI is spawned on its pty only when a read-write client attaches, so
 * the TUI's terminal queries reach the person's real terminal.
 */
export async function startCodexHrcptySeat(input: {
  s: CodexDriverState
  options: CodexAppServerDriverOptions
  events: CodexDriverEvents
  ctx: DriverContext
  spec: ChildProcessInvocationSpec
  lease: HrcptyLease
  websocketPath: string
  attachTokenPath: string
  controlSocketPath: string
  runtimeId: string | undefined
  /** The hook env the tmux route gives the wrapper; here it belongs on the app-server. */
  hookEnv: Record<string, string>
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void
}): Promise<void> {
  const { s, options, events, ctx, spec, lease } = input
  const { emitDiagnostic } = events
  const controller = new HrcptyPtyController({
    socketPath: lease.socketPath,
    allowedOps: lease.allowedOps,
    ...(options.hrcpty?.token !== undefined ? { token: options.hrcpty.token } : {}),
    ...(options.hrcpty?.connect !== undefined ? { connect: options.hrcpty.connect } : {}),
  })
  let hello: Awaited<ReturnType<HrcptyPtyController['hello']>>
  try {
    hello = await controller.hello()
  } catch (error) {
    controller.close()
    throw new BrokerError(
      BrokerErrorCode.InvalidInvocationState,
      `leased hrcpty supervisor unreachable at ${lease.socketPath}: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  s.hrcpty = controller
  s.tuiPid = hello.child.state === 'running' ? (hello.child.pid ?? undefined) : undefined
  s.tuiSpawning = false

  await rm(input.websocketPath, { force: true }).catch(() => undefined)
  await rm(input.attachTokenPath, { force: true }).catch(() => undefined)
  s.rolloutMarkerPath = input.attachTokenPath.replace(/\.attach$/, '.rollout')
  await rm(s.rolloutMarkerPath, { force: true }).catch(() => undefined)
  // The env the tmux route's wrapper hands its app-server: lockedEnv,
  // dispatchEnv and the hook env over the runner's complete-environment base.
  const proc = spawn(
    spec.process.command,
    ['app-server', '--listen', `unix://${input.websocketPath}`],
    {
      cwd: spec.process.cwd,
      env: buildTmuxLaunchArtifactEnv(
        { ...spec.process.lockedEnv, ...(ctx.dispatchEnv ?? {}), ...input.hookEnv },
        spec.process.pathPrepend
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  // The websocket is the transport; nothing is written to or read from stdio.
  proc.stdin.end()
  proc.stdout.resume()
  s.proc = proc
  s.hrcptyEnding = undefined
  proc.on('exit', input.onExit)
  proc.on('exit', () => void endCodexHrcptySeat(s, stopGraceMs(spec)))
  createInterface({ input: proc.stderr }).on('line', (line) => {
    if (line.trim().length > 0) emitDiagnostic('info', line)
  })
  await appServerSpawned(proc, spec.process)

  const tuiArgv = [
    ...buildCodexTuiWrapperArgvPrefix(options.codexTuiLauncher),
    '--attach-only',
    '--command',
    spec.process.command,
    '--socket',
    input.websocketPath,
    '--attach-token',
    input.attachTokenPath,
    '--rollout-marker',
    s.rolloutMarkerPath,
    '--control-socket',
    input.controlSocketPath,
    '--invocation-id',
    ctx.invocationId,
    ...(input.runtimeId !== undefined ? ['--runtime-id', input.runtimeId] : []),
    ...codexTuiModelArgs(s.driverSpec),
  ]
  const tuiEnv = buildTmuxLaunchArtifactEnv(
    { ...spec.process.lockedEnv, ...(ctx.dispatchEnv ?? {}) },
    spec.process.pathPrepend
  )

  // Step 2: spawn on a read-write attach when no TUI is alive. No cols/rows:
  // hrc-pty applied the attaching client's size before replay.
  async function spawnTuiForAttach(): Promise<void> {
    if (s.tuiPid !== undefined || s.tuiSpawning || s.stopping || s.terminalEmitted) return
    s.tuiSpawning = true
    try {
      const spawned = await controller.spawn({ argv: tuiArgv, env: tuiEnv, cwd: spec.process.cwd })
      s.tuiPid = spawned.pid
      emitDiagnostic('info', 'Codex TUI spawned for a read-write attach', {
        pid: spawned.pid,
        cols: spawned.cols,
        rows: spawned.rows,
      })
    } catch (error) {
      // A racing second attach finds the first one's TUI (§7).
      if (error instanceof HrcptyRpcError && error.code === 'child_alive') return
      emitDiagnostic('error', 'Codex TUI spawn failed', {
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof HrcptyRpcError ? { code: error.code } : {}),
      })
    } finally {
      s.tuiSpawning = false
    }
  }

  function onEvent(event: HrcptyEvent): void {
    if (event.method === 'client.attached') {
      if (event.params['readOnly'] === false) void spawnTuiForAttach()
      return
    }
    if (event.method === 'child.exited') {
      const pid = event.params['pid']
      if (s.tuiPid === undefined || pid === s.tuiPid) s.tuiPid = undefined
    }
  }

  s.hrcptyEvents = await controller.subscribeEvents(onEvent, () => {
    if (s.stopping || s.terminalEmitted) return
    emitDiagnostic('warn', 'hrc-pty events subscription closed; TUI spawn on attach is off', {
      socketPath: lease.socketPath,
    })
  })
  // A client that attached before the subscription existed sent no event.
  const status = await controller.status()
  const clients = status['clients'] as { readWrite?: unknown } | undefined
  if (typeof clients?.readWrite === 'number' && clients.readWrite > 0) {
    await spawnTuiForAttach()
  }

  ctx.emit(
    'terminal.surface.reported',
    { kind: 'hrcpty-socket' as const, socketPath: lease.socketPath },
    { driver: { kind: 'codex-app-server', rawType: 'hrcpty.surface' } }
  )
}

/**
 * End an hrcpty seat's presentation: the broker stop path (§5), and also any
 * loss of the broker-owned app-server or its transport. Codex 0.163's remote
 * TUI does not exit when its server goes; it sits on "Reconnecting to
 * server…" until signalled, so the seat signals it through hrc-pty instead of
 * leaving it for lease end. Idempotent.
 */
export function endCodexHrcptySeat(s: CodexDriverState, graceMs: number): Promise<void> {
  s.hrcptyEnding ??= (async () => {
    s.hrcptyEvents?.close()
    s.hrcptyEvents = undefined
    if (s.tuiPid !== undefined) await s.hrcpty?.signal('TERM').catch(() => undefined)
    s.hrcpty?.close()
    s.rpc?.close()
    const proc = s.proc
    if (proc !== undefined && proc.exitCode === null && proc.signalCode === null) {
      await terminateProcess({ proc, graceMs })
    }
  })()
  return s.hrcptyEnding
}
