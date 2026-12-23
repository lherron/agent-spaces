import { expect, test } from 'bun:test'
import { watch } from 'node:fs'
import { createClaudeTranscriptWakeup } from '../../../src/drivers/claude-code-tmux/transcript-wakeup'

test('a silent watcher still drains early writes and stops on close', async () => {
  let reads = 0
  let notify: (() => void) | undefined
  const wakeup = createClaudeTranscriptWakeup({
    watch(path, options, listener) {
      notify = listener
      return watch(path, options, () => {})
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
  const atClose = reads
  notify?.()
  await Bun.sleep(1100)
  expect(reads).toBe(atClose)
})
