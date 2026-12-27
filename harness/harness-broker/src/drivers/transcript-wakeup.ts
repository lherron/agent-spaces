import { type FSWatcher, existsSync, watch } from 'node:fs'

export type TranscriptWatch = (
  path: string,
  options: { persistent: false },
  listener: () => void
) => FSWatcher

export interface TranscriptWakeupOptions {
  /** Test seam for watcher error/re-arm lifecycle; production uses node:fs. */
  watch?: TranscriptWatch | undefined
  /** Read the transcript to EOF; called on every native change notification. */
  onChange: () => void
  /** The watcher failed past its one recovery; native wakeup is gone for good. */
  onLost: (path: string, detail: string) => void
}

export interface TranscriptWakeup {
  /** Set when native wakeup was lost. */
  readonly lostReason: string | undefined
  /** Forget everything for a fresh invocation. */
  reset(): void
  /** Name the transcript; arm now when the file already exists. */
  select(path: string): void
  /** Called once the selected transcript is known to exist; arm if not yet armed. */
  available(path: string): void
  /**
   * New rows are due, though no hook will announce them: read again at a few
   * short delays, because native notifications can be seconds late on a
   * troubled host.
   */
  expectRows(): void
  close(): void
}

const CATCH_UP_DELAYS_MS = [250, 1000, 3000]

/**
 * Native fs wakeup for provider JSONL transcripts. A watcher error re-arms
 * once; a second error (or any arm failure other than the expected lazy ENOENT
 * at select time) degrades the seat to `native_wakeup_lost`.
 */
export function createTranscriptWakeup(options: TranscriptWakeupOptions): TranscriptWakeup {
  const transcriptWatch: TranscriptWatch =
    options.watch ?? ((path, watchOptions, listener) => watch(path, watchOptions, listener))
  let watcher: FSWatcher | undefined
  const catchUps: ReturnType<typeof setTimeout>[] = []
  let transcriptPath: string | undefined
  let recoveryUsed = false
  let lostReason: string | undefined

  function catchUp(): void {
    const armed = watcher
    if (armed === undefined) return
    for (const delay of CATCH_UP_DELAYS_MS) {
      const read = () => {
        if (watcher === armed) options.onChange()
      }
      catchUps.push(setTimeout(read, delay).unref())
    }
  }

  function close(): void {
    const previous = watcher
    watcher = undefined
    for (const timer of catchUps) clearTimeout(timer)
    catchUps.length = 0
    previous?.close()
  }

  function degrade(path: string, error: unknown): void {
    if (lostReason !== undefined) return
    lostReason = 'native_wakeup_lost'
    close()
    options.onLost(path, error instanceof Error ? error.message : String(error))
  }

  function arm(path: string, phase: 'session-start' | 'hook' | 'rearm'): boolean {
    if (lostReason !== undefined || transcriptPath !== path || watcher !== undefined) {
      return watcher !== undefined
    }
    try {
      const changed = () => {
        if (watcher === armed) options.onChange()
      }
      const armed = transcriptWatch(path, { persistent: false }, changed)
      watcher = armed
      // Bun on macOS can miss writes just after watch returns, even at 1s
      // under load. Drain early for latency, then twice more for slow arms.
      // After that, native events, hooks and expectRows drive reads.
      catchUp()
      armed.on('error', (error) => {
        if (watcher !== armed || transcriptPath !== path) return
        close()
        if (recoveryUsed) {
          degrade(path, error)
          return
        }
        recoveryUsed = true
        if (arm(path, 'rearm')) options.onChange()
      })
      return true
    } catch (error) {
      // A harness may name the eventual transcript path before creating the
      // file. That select-time ENOENT is an expected lazy-arm state, not
      // capture degradation.
      if (phase === 'session-start' && isEnoent(error)) return false
      degrade(path, error)
      return false
    }
  }

  return {
    get lostReason() {
      return lostReason
    },
    reset() {
      close()
      transcriptPath = undefined
      recoveryUsed = false
      lostReason = undefined
    },
    select(path) {
      close()
      transcriptPath = path
      recoveryUsed = false
      if (existsSync(path)) arm(path, 'session-start')
    },
    available(path) {
      if (transcriptPath === path && watcher === undefined) arm(path, 'hook')
    },
    expectRows: catchUp,
    close,
  }
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}
