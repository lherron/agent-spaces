import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { errorMessage } from '../../errors'
import { CodexUnixWebSocketRpcClient } from '../codex-app-server/rpc-client'
import { CODEX_DESKTOP_DRIVER_VERSION, type CodexDesktopDriverSpec } from './spec'

const PROBE_MS = 2_000
const RESUME_MS = 5_000
const SUBSCRIPTION_MS = 120_000
const RETRY_MS = 10_000

type WakeTarget = Pick<CodexDesktopDriverSpec, 'codexHome' | 'threadId'>

async function connectHost(socketPath: string, codexHome: string, signal: AbortSignal) {
  const probe = AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)])
  probe.throwIfAborted()
  const disconnected = new AbortController()
  const rpc = new CodexUnixWebSocketRpcClient(socketPath, {
    onError: (error) => disconnected.abort(error),
  })
  const abort = () => rpc.close(probe.reason)
  probe.addEventListener('abort', abort, { once: true })
  try {
    await rpc.ready()
    const initialized = await rpc.sendRequest<{ codexHome?: string }>('initialize', {
      clientInfo: { name: 'harness-broker-codex-desktop', version: CODEX_DESKTOP_DRIVER_VERSION },
      capabilities: { experimentalApi: true },
    })
    if (initialized.codexHome !== codexHome) {
      rpc.close()
      return undefined
    }
    await rpc.sendNotification('initialized', {})
    return { rpc, disconnected: disconnected.signal, socketPath }
  } catch (error) {
    rpc.close()
    throw error
  } finally {
    probe.removeEventListener('abort', abort)
  }
}

export function createHostWake(
  diagnostic: (reason: string) => void,
  {
    daemonDirectory = `/tmp/codex-daemon-${process.getuid?.()}`,
    retryMs = RETRY_MS,
  }: { daemonDirectory?: string; retryMs?: number } = {}
) {
  let active: AbortController | undefined
  let cachedSocket: string | undefined
  const reasons = new Set<string>()

  function report(reason: string, signal: AbortSignal): void {
    if (signal.aborted || reasons.has(reason)) return
    reasons.add(reason)
    diagnostic(reason)
  }

  async function findHost(codexHome: string, signal: AbortSignal) {
    if (cachedSocket !== undefined) {
      try {
        const host = await connectHost(cachedSocket, codexHome, signal)
        if (host !== undefined) return host
      } catch (error) {
        report(`could not reconnect to the owning server: ${errorMessage(error)}`, signal)
      }
      cachedSocket = undefined
    }

    signal.throwIfAborted()
    const entries = await readdir(daemonDirectory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    // Probe in parallel so a stale or unresponsive socket cannot delay the owner probe.
    const candidates = await Promise.all(
      entries
        .filter((entry) => entry.isSocket() && !entry.name.endsWith('.lock'))
        .map((entry) =>
          connectHost(join(daemonDirectory, entry.name), codexHome, signal).catch(() => undefined)
        )
    )
    const host = candidates.find((candidate) => candidate !== undefined)
    for (const candidate of candidates) {
      if (candidate !== host) candidate?.rpc.close()
    }
    if (host === undefined) throw new Error(`no owning Codex daemon for ${codexHome}`)
    cachedSocket = host.socketPath
    return host
  }

  async function wake(target: WakeTarget, signal: AbortSignal): Promise<void> {
    const host = await findHost(target.codexHome, signal)
    const { rpc, disconnected } = host
    const lifetime = AbortSignal.any([signal, disconnected, AbortSignal.timeout(SUBSCRIPTION_MS)])
    const close = () => rpc.close(lifetime.reason)
    lifetime.addEventListener('abort', close, { once: true })
    try {
      lifetime.throwIfAborted()
      const resumeTimer = setTimeout(
        () => rpc.close(new Error('Codex thread/resume timed out')),
        RESUME_MS
      )
      resumeTimer.unref()
      try {
        await rpc.sendRequest('thread/resume', {
          threadId: target.threadId,
          history: null,
          path: null,
          excludeTurns: true,
        })
      } finally {
        clearTimeout(resumeTimer)
      }
      await delay(SUBSCRIPTION_MS, undefined, { signal: lifetime, ref: false }).catch(() => {
        if (disconnected.aborted) throw disconnected.reason
      })
    } catch (error) {
      if (!signal.aborted && disconnected.aborted) cachedSocket = undefined
      throw error
    } finally {
      lifetime.removeEventListener('abort', close)
      rpc.close()
    }
  }

  async function run(target: WakeTarget, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const started = performance.now()
      try {
        await wake(target, signal)
      } catch (error) {
        report(errorMessage(error), signal)
      }
      if (!signal.aborted) {
        await delay(Math.max(0, retryMs - (performance.now() - started)), undefined, {
          signal,
          ref: false,
        }).catch(() => undefined)
      }
    }
  }

  return {
    start(target: WakeTarget): void {
      if (active !== undefined) return
      active = new AbortController()
      void run(target, active.signal)
    },
    stop(): void {
      active?.abort()
      active = undefined
    },
  }
}
