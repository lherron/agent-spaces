/**
 * aspd's log lines and the file they are written to (T-08787, T-11829).
 *
 * Every line is the collective's L2 shape (references/logging.md):
 * `{ts, level, component, event, data}`, `data` omitted when empty.
 */
import { appendFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { Writable } from 'node:stream'

export type AspdLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** One aspd log line in the collective's L2 shape. */
export function formatAspdLogLine(
  level: AspdLogLevel,
  component: string,
  event: string,
  data: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    ts: new Date().toISOString(),
    level,
    component,
    event,
    ...(Object.keys(data).length > 0 ? { data } : {}),
  })
}

/** A Writable that turns raw text written to it into L2 lines on `log`. */
export function l2Stream(log: (line: string) => void, event: string): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      const text = String(chunk).trimEnd()
      if (text !== '') log(formatAspdLogLine('error', 'rpc', event, { message: text }))
      callback()
    },
  })
}

/**
 * aspd's own log. Lines are buffered and appended asynchronously on a short
 * interval so the request path never blocks on disk. Every flush opens the file
 * for append (O_APPEND), so the collective's copytruncate rotation (logging
 * standard L4) leaves no offset gap: the next write lands at the new end. aspd
 * does not rotate its own log. `flushSync` covers process exit so a clean
 * shutdown or crash loses nothing that was buffered.
 */
export interface AspdFileLog {
  write(line: string): void
  flush(): Promise<void>
  flushSync(): void
  close(): Promise<void>
}

export interface AspdFileLogOptions {
  path: string
  flushIntervalMs?: number | undefined
  maxBufferedBytes?: number | undefined
}

export function createAspdFileLog(options: AspdFileLogOptions): AspdFileLog {
  const { path } = options
  const maxBufferedBytes = options.maxBufferedBytes ?? 8 * 1024 * 1024
  let pending: string[] = []
  let pendingBytes = 0
  let dropped = 0
  let flushing: Promise<void> | undefined

  const take = (): string | undefined => {
    if (dropped > 0) {
      pending.push(formatAspdLogLine('warn', 'log', 'log.dropped', { lines: dropped }))
      dropped = 0
    }
    if (pending.length === 0) return undefined
    const chunk = `${pending.join('\n')}\n`
    pending = []
    pendingBytes = 0
    return chunk
  }

  const flushOnce = async (): Promise<void> => {
    const chunk = take()
    if (chunk === undefined) return
    try {
      await appendFile(path, chunk)
    } catch (error) {
      process.stderr.write(
        `${formatAspdLogLine('error', 'log', 'log.write_failed', { path, error: String(error) })}\n`
      )
    }
  }

  const flush = (): Promise<void> => {
    flushing ??= flushOnce().finally(() => {
      flushing = undefined
    })
    return flushing
  }

  const timer = setInterval(() => void flush(), options.flushIntervalMs ?? 250)
  timer.unref?.()

  return {
    write(line) {
      const bytes = Buffer.byteLength(line) + 1
      if (pendingBytes + bytes > maxBufferedBytes) {
        dropped += 1
        return
      }
      pending.push(line)
      pendingBytes += bytes
    },
    async flush() {
      await flush()
      // A write may have landed while the previous flush was in progress.
      if (pending.length > 0 || dropped > 0) await flush()
    },
    flushSync() {
      const chunk = take()
      if (chunk === undefined) return
      try {
        appendFileSync(path, chunk)
      } catch {
        process.stderr.write(chunk)
      }
    },
    async close() {
      clearInterval(timer)
      await this.flush()
    },
  }
}
