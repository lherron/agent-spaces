import { describe, expect, test } from 'bun:test'
import { emitTurn, withCodexTui } from './codex-tui-transport-support'

/**
 * Codex runs a seat's helper agents as threads on the seat's own connection.
 * The parent's `subAgentActivity` item names each one before its first frame.
 */
const spawnHelper = (parent: string, turnId: string, helper: string) => ({
  threadId: parent,
  turnId,
  item: {
    id: `spawn_${helper}`,
    type: 'subAgentActivity',
    kind: 'started',
    agentThreadId: helper,
    agentPath: `/root/${helper}`,
  },
})

describe('codex helper agents', () => {
  test('a helper finishing mid-turn leaves the seat turn open, then ends it once', async () => {
    await withCodexTui('inv_codex_tui_helpers', ({ emit, startTurn, ofType, since }) => {
      startTurn('turn_seat')
      emit('item/started', spawnHelper('thread_test', 'turn_seat', 'thread_helper'))
      emit('turn/started', { threadId: 'thread_helper', turn: { id: 'turn_helper' } })
      // A helper can start helpers of its own.
      emit('item/started', spawnHelper('thread_helper', 'turn_helper', 'thread_nested'))
      for (const [threadId, turnId] of [
        ['thread_nested', 'turn_nested'],
        ['thread_helper', 'turn_helper'],
      ]) {
        emit('item/completed', {
          threadId,
          turnId,
          item: { id: `msg_${turnId}`, type: 'agentMessage', text: 'helper prose' },
        })
        emit('error', { threadId, turnId, willRetry: false, error: { message: 'helper failed' } })
        emit('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      }
      expect(ofType('turn.completed')).toEqual([])
      expect(ofType('turn.failed')).toEqual([])

      emit('turn/completed', {
        threadId: 'thread_test',
        turn: { id: 'turn_seat', status: 'completed' },
      })
      expect(ofType('turn.completed').map((event) => event.turnId)).toEqual(['turn_seat'] as never)
      expect(JSON.stringify(since())).not.toContain('helper prose')
    })
  })

  test('a thread the operator opens in the terminal is still followed', async () => {
    await withCodexTui('inv_codex_tui_new_thread', ({ rpc, emit, ofType }) => {
      emit('thread/started', { thread: { id: 'thread_new', parentThreadId: null } })
      emit('turn/started', { threadId: 'thread_new', turn: { id: 'turn_new' } })
      emit('turn/completed', {
        threadId: 'thread_new',
        turn: { id: 'turn_new', status: 'completed' },
      })
      emitTurn(rpc, 'turn_seat')
      expect(ofType('turn.completed').map((event) => event.turnId)).toEqual([
        'turn_new',
        'turn_seat',
      ] as never)
    })
  })
})
