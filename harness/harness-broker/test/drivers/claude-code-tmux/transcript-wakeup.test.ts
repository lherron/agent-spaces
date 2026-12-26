import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import { createClaudeTranscriptWakeup } from '../../../src/drivers/claude-code-tmux/transcript-wakeup'

test('a silent watcher still drains early writes and stops on close', async () => {
  let reads = 0
  let closes = 0
  class SilentWatcher extends EventEmitter implements FSWatcher {
    close() {
      closes++
    }

    ref() {
      return this
    }

    unref() {
      return this
    }
  }

  let notify: (() => void) | undefined
  const wakeup = createClaudeTranscriptWakeup({
    // A double: arming a real macOS watcher can block for seconds on a loaded host.
    watch(_path, _options, listener) {
      notify = listener
      return new SilentWatcher()
    },
    onChange() {
      reads++
    },
    onLost(_path, detail) {
      throw new Error(detail)
    },
  })
  try {
    wakeup.select(import.meta.path)
    expect(reads).toBe(0)
    await Bun.sleep(500)
    expect(reads).toBeGreaterThan(0)
  } finally {
    wakeup.close()
  }
  expect(closes).toBe(1)
  const atClose = reads
  notify?.()
  await Bun.sleep(1100)
  expect(reads).toBe(atClose)
})
