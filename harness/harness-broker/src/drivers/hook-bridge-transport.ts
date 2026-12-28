import { connect } from 'node:net'

/**
 * Shared transport mechanics for the broker-owned hook bridges (claude-code-tmux
 * and codex-cli-tmux). Both bridges read raw hook JSON on stdin, wrap it in a
 * driver-specific envelope (the builders legitimately diverge — Claude requires
 * a callbackSocket, Codex keeps it optional), and post the serialized envelope
 * to the broker callback unix socket.
 *
 * Only the transport is shared here; the envelope CONTRACT stays per-driver.
 */

/** Drain a readable stream to a UTF-8 string. */
export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Parse the raw hook JSON. Empty stdin becomes an empty hook object; a non-JSON
 * payload is forwarded verbatim under `{ raw }` so the broker can diagnose it
 * rather than silently dropping the event.
 */
export function parseHookJson(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return {}
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return { raw: trimmed }
  }
}

/**
 * Connect to the broker callback socket and write the serialized envelope.
 *
 * The broker answers every envelope with a short body (`ok` or a decision).
 * This fire-and-forget path ignores the body but MUST drain it: a paused
 * readable never reaches `end`, so `close` never fires and the bridge hangs
 * until Claude's hook timeout (bun >= 1.4 busy-spins at 100% CPU on that
 * half-closed socket; bun 1.3 only appeared to work because it lost the
 * server's response bytes on a `conn.end(data)` client).
 */
export async function postEnvelope(socketPath: string, envelope: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const conn = connect(socketPath)
    conn.on('error', reject)
    conn.resume()
    conn.on('connect', () => {
      conn.end(JSON.stringify(envelope))
    })
    conn.on('close', () => resolve())
  })
}

/** Connect to the broker callback socket, write an envelope, and read the response body. */
export async function postEnvelopeAndRead(
  socketPath: string,
  envelope: unknown,
  options: { timeoutMs?: number | undefined } = {}
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const conn = connect(socketPath)
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      conn.destroy()
      resolve('')
    }, options.timeoutMs ?? 1000)
    const finish = (value: string) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(value)
    }
    conn.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    conn.on('data', (chunk: Buffer) => chunks.push(chunk))
    conn.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    conn.on('close', () => finish(Buffer.concat(chunks).toString('utf8')))
    conn.on('connect', () => {
      conn.write(JSON.stringify(envelope))
    })
  })
}

/**
 * Wall-clock ceiling for one hook bridge process (T-12660, T-14447). Legitimate
 * work is a stdin read plus at most ~2 s of broker and mail queries; anything
 * still alive at this point is blocked on a stdin writer or a peer that will
 * never finish, and exits quietly.
 */
export const HOOK_BRIDGE_DEADLINE_MS = 30_000

/**
 * Arm an unref'd wall-clock ceiling for one hook bridge process. It never holds
 * a finished bridge open; if the bridge is still blocked at the deadline, it
 * runs `onTimeout` (for fail-open output) and exits 0.
 */
export function armHookBridgeDeadline(
  onTimeout?: () => void,
  deadlineMs: number = HOOK_BRIDGE_DEADLINE_MS
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    try {
      onTimeout?.()
    } finally {
      process.exit(0)
    }
  }, deadlineMs)
  timer.unref()
  return timer
}

/**
 * Shared CLI entrypoint for the hook bridges. Resolves `--socket <path>`,
 * exits(1) with a usage error if absent, otherwise runs the driver bridge and
 * swallows delivery errors (hooks are best-effort observability, not turn gates).
 */
export async function runHookBridgeCli(options: {
  commandName: string
  args: string[]
  run: (params: { socketPath: string }) => Promise<void>
}): Promise<void> {
  const { commandName, args, run } = options
  const socketIdx = args.indexOf('--socket')
  const socketPath = socketIdx !== -1 ? args[socketIdx + 1] : undefined
  if (socketPath === undefined || socketPath.length === 0) {
    process.stderr.write(`${commandName} requires --socket <path>\n`)
    process.exit(1)
    return
  }
  const deadline = armHookBridgeDeadline()
  try {
    await run({ socketPath })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${commandName} delivery failed: ${message}\n`)
  } finally {
    clearTimeout(deadline)
  }
}
