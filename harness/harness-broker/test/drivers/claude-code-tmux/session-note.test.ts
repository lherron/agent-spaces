import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { runClaudeHookBridge } from '../../../src/drivers/claude-code-tmux/hook-bridge'
import { listenForHookEnvelopes } from '../../../src/drivers/hook-callback/listener'

test.each([
  ['the resumed conversation', { source: 'resume', session_id: 'prior' }, true],
  ['another conversation resumed in the terminal', { source: 'resume', session_id: 'x' }, false],
  ['a cleared conversation', { source: 'clear', session_id: 'prior' }, false],
])('the resume note is added for %s: %p', async (_name, payload, added) => {
  const root = await mkdtemp(join(tmpdir(), 'claude-note-'))
  const socketPath = join(root, 'b.sock')
  const listener = await listenForHookEnvelopes(socketPath, () => {})
  let output = ''
  try {
    await runClaudeHookBridge({
      socketPath,
      stdin: Readable.from([JSON.stringify({ hook_event_name: 'SessionStart', ...payload })]),
      env: {
        HARNESS_BROKER_INVOCATION_ID: 'inv_note',
        HARNESS_BROKER_CALLBACK_SOCKET: socketPath,
        HARNESS_BROKER_HOOK_GENERATION: '1',
        HARNESS_BROKER_SESSION_NOTE: JSON.stringify({ sessionId: 'prior', note: '181 "ran"\n' }),
      },
      stdout: {
        write: (chunk: unknown) => {
          output += String(chunk)
          return true
        },
      },
    })
  } finally {
    await listener.close()
    await rm(root, { recursive: true, force: true })
  }
  expect(output === '' ? undefined : JSON.parse(output)).toEqual(
    added
      ? {
          hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '181 "ran"\n' },
        }
      : undefined
  )
})
