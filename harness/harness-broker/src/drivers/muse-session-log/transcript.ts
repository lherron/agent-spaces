import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { InvocationEventEnvelope } from 'spaces-harness-broker-protocol'
import { createJsonlByteOffsetTailer } from '../jsonl-byte-tailer'
import type { JsonlByteOffsetTailer } from '../jsonl-byte-tailer'
import { type MuseSessionLogNormalizer, parseMuseSessionLine } from './log-events'

export interface MuseSessionTranscriptReader {
  /** Discover the session log (or keep waiting) and emit new envelopes. */
  poll(): InvocationEventEnvelope[]
  reset(): void
}

export interface MuseSessionTranscriptReaderOptions {
  /** `<data>/muse` — sessions live under `<dataDir>/sessions/YYYY/MM/DD/<session-id>/session.jsonl`. */
  dataDir: string
  normalizer: MuseSessionLogNormalizer
  tailer?: JsonlByteOffsetTailer | undefined
  /** When set, locate the specific session id rather than the first session in the tree. */
  sessionId?: (() => string | undefined) | undefined
  /** Start at EOF when attaching to a resumed session log. */
  startAtEnd?: boolean | undefined
}

/**
 * Locate a `session.jsonl` under `<dataDir>/sessions/`. When `sessionId` is
 * given, matches `<dataDir>/sessions/.../<sessionId>/session.jsonl`; otherwise
 * returns the first session file found (used by single-session isolated homes).
 */
export function discoverMuseSessionLog(
  dataDir: string,
  stickyPath?: string | undefined,
  sessionId?: string | undefined
): string | undefined {
  if (stickyPath !== undefined) return stickyPath
  const root = join(dataDir, 'sessions')
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const path = join(dir, entry)
      if (entry === 'session.jsonl') {
        if (sessionId !== undefined && basename(dirname(path)) !== sessionId) continue
        try {
          if (statSync(path).isFile()) found.push(path)
        } catch {
          continue
        }
        continue
      }
      walk(path, depth + 1)
    }
  }
  walk(root, 0)
  if (found.length === 0) return undefined
  found.sort()
  return found[0]
}

export function createMuseSessionTranscriptReader(
  options: MuseSessionTranscriptReaderOptions
): MuseSessionTranscriptReader {
  const tailer = options.tailer ?? createJsonlByteOffsetTailer()
  let stickyPath: string | undefined

  return {
    poll(): InvocationEventEnvelope[] {
      const targetSessionId = options.sessionId?.()
      if (options.sessionId !== undefined && targetSessionId === undefined) return []
      const path = discoverMuseSessionLog(options.dataDir, stickyPath, targetSessionId)
      if (path === undefined) return []
      if (stickyPath === undefined) {
        stickyPath = path
        tailer.retarget(path, options.startAtEnd === true ? { startAtEnd: true } : undefined)
      }
      const out: InvocationEventEnvelope[] = []
      tailer.readNewLines((line) => {
        for (const record of parseMuseSessionLine(line)) {
          out.push(...options.normalizer.normalizeRecord(record))
        }
      })
      return out
    },

    reset(): void {
      stickyPath = undefined
      tailer.clear()
    },
  }
}
