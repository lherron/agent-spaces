/**
 * `aspd`'s Unix-socket listener: the ASPC compile plane, preparation only
 * (T-08539, docs/aspd.md). Compile methods come from
 * `registerAspcCompileMethods`; there is no broker or invocation start route.
 *
 * Activation retires a daemon with SIGTERM: admission stops on the listener AND
 * on every existing connection before in-flight requests drain, so a connection
 * opened before activation can never admit work into the retiring release.
 */
import { lstatSync, statSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { type Server, type Socket, connect, createServer } from 'node:net'
import type { AspcMethodServer, AspcService } from 'spaces-aspc'
import { registerAspcCompileMethods } from 'spaces-aspc'
import type { UsageMetrics } from 'spaces-config/usage-metrics'
import type { AspReleaseIdentity } from 'spaces-harness-broker-protocol'
import { type ProtocolServer, createProtocolServer } from 'spaces-harness-broker/protocol-server'
import { formatAspdLogLine, l2Stream } from './log.js'
import { observeConnection, observeRequest } from './observation.js'
import {
  ASPD_MAX_FRAME_BYTES,
  adviseAspdError,
  createAspdSurface,
  toAspdServiceError,
} from './surface.js'

export interface AspdServerOptions {
  socketPath: string
  service: AspcService
  log?: ((line: string) => void) | undefined
  /** In-flight requests older than this log `request.slow` (default 2000ms). */
  slowRequestMs?: number | undefined
  releaseIdentity?: AspReleaseIdentity | undefined
  /**
   * Usage metrics (`aspd-<day>.ndjson`): one `request` row per minute per
   * (op, client, outcome) and one `connection` row per minute per client.
   * Additive to the L3 `rpc.request` line, which stays unchanged.
   */
  metrics?: UsageMetrics | undefined
}

export interface AspdServer {
  /** Requests admitted and not yet answered. */
  inFlight(): number
  /**
   * Stop admitting on the listener and every connection, remove the socket
   * node, wait for in-flight requests to reply, then close all connections.
   */
  retire(): Promise<void>
}

const NEVER_ADMITTED = new Promise<never>(() => {})

export async function startAspdServer(options: AspdServerOptions): Promise<AspdServer> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`))
  const slowRequestMs = options.slowRequestMs ?? 2_000
  const { socketPath } = options
  let admitting = true
  let inFlight = 0
  let drained: (() => void) | undefined
  const connections = new Map<Socket, ProtocolServer>()
  let nextConnection = 1
  const surface = createAspdSurface(options.releaseIdentity)
  const answered = (): void => {
    inFlight -= 1
    if (inFlight === 0) drained?.()
  }

  await reclaimStaleSocket(socketPath)

  const netServer: Server = createServer((socket) => {
    const connectionId = nextConnection++
    if (!admitting) {
      socket.destroy()
      return
    }
    const observer = observeConnection(log, options.metrics)
    const server = createProtocolServer({
      stdin: socket,
      stdout: socket,
      // The protocol server's own diagnostics become L2 lines, never raw text.
      stderr: l2Stream(log, 'rpc.observe-failed'),
      maxFrameBytes: ASPD_MAX_FRAME_BYTES,
      rejectEmptyFrames: true,
      decorateError: adviseAspdError,
      onRequestComplete: observer.onRequestComplete,
    })
    const gated: AspcMethodServer = {
      register(method, handler) {
        surface.addCompileOp(method)
        server.register(method, async (request) => {
          // Checked at dispatch, not at read: a frame already buffered when
          // retirement began is never admitted into this release.
          if (!admitting) {
            log(
              formatAspdLogLine('warn', 'rpc', 'request.refused-retiring', {
                conn: connectionId,
                id: String(request.id),
                method: request.method,
              })
            )
            return NEVER_ADMITTED
          }
          // In flight until the reply frame is written, so retirement never
          // closes a connection ahead of its reply.
          inFlight += 1
          return observeRequest({
            log,
            slowRequestMs,
            releaseId: options.releaseIdentity?.releaseId ?? 'unbound',
            connectionId,
            method,
            request,
            handler,
            onAnswered: answered,
          }).catch((error: unknown) => {
            throw toAspdServiceError(error)
          })
        })
      },
    }
    registerAspcCompileMethods(gated, { service: options.service })
    surface.registerDiscovery(server)
    connections.set(socket, server)
    void server.start()
    let closed = false
    const cleanup = (): void => {
      connections.delete(socket)
      void server.close()
      if (closed) return
      closed = true
      observer.closed()
    }
    socket.once('close', cleanup)
    socket.once('error', cleanup)
  })

  await new Promise<void>((resolve, reject) => {
    netServer.once('error', reject)
    netServer.listen(socketPath, () => {
      netServer.removeListener('error', reject)
      resolve()
    })
  })
  const boundInode = process.platform === 'win32' ? undefined : statSync(socketPath).ino
  log(formatAspdLogLine('info', 'rpc', 'rpc.listen', { listener: 'aspd', address: socketPath }))

  return {
    inFlight: () => inFlight,
    async retire(): Promise<void> {
      if (!admitting) return
      admitting = false
      log(
        formatAspdLogLine('info', 'aspd', 'retire.begin', {
          inFlight,
          connections: connections.size,
        })
      )
      netServer.close()
      // Windows AF_UNIX reparse points have no comparable inode. Reuse the
      // startup probe so a replacement listener is left alone.
      if (process.platform === 'win32') {
        await reclaimStaleSocket(socketPath).catch((error) =>
          log(formatAspdLogLine('warn', 'aspd', 'retire.socket', { error: String(error) }))
        )
      }
      try {
        if (boundInode !== undefined && statSync(socketPath).ino === boundInode)
          await unlink(socketPath)
      } catch {
        // Already gone.
      }
      if (inFlight > 0) {
        await new Promise<void>((resolve) => {
          drained = resolve
        })
      }
      // Half-close every connection and wait until its buffered replies have
      // flushed and the peer is gone: the process exits when this resolves.
      await Promise.all([...connections].map(([socket, server]) => closeConnection(socket, server)))
      log(formatAspdLogLine('info', 'aspd', 'retire.drained'))
    },
  }
}

function closeConnection(socket: Socket, server: ProtocolServer): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      void server.close().then(() => resolve())
    }
    const timer = setTimeout(() => {
      socket.destroy()
    }, 10_000)
    if (socket.destroyed) {
      done()
      return
    }
    socket.once('close', done)
    socket.end()
  })
}

async function reclaimStaleSocket(socketPath: string): Promise<void> {
  try {
    const node = process.platform === 'win32' ? lstatSync(socketPath) : statSync(socketPath)
    if (process.platform === 'win32' && !node.isSocket()) throw new Error('Expected a socket')
  } catch (error) {
    if (process.platform !== 'win32') return
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    // AF_UNIX reparse points report EACCES even after their listener dies.
    if (code !== 'EACCES') throw error
  }
  const alive = await new Promise<boolean>((resolve, reject) => {
    const probe = connect({ path: socketPath })
    probe.once('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (process.platform === 'win32' && error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED')
        reject(error)
      else resolve(false)
    })
  })
  if (alive) throw new Error(`aspd socket already served by a live listener: ${socketPath}`)
  await unlink(socketPath).catch(() => {})
}
