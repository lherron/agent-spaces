import { expect, test } from 'bun:test'
import type {
  InvocationEvent,
  InvocationEventEnvelope,
  InvocationEventFor,
  InvocationEventType,
} from 'spaces-harness-broker-protocol'
import { createAntigravityHookEvents } from '../src/drivers/antigravity-cli-hrcpty/hook-events'
import { ANTIGRAVITY_HOOK_GENERATION } from '../src/drivers/antigravity-shared/hook-env'
import { invocationIdFrom } from './ids'

function fixture() {
  const seen: string[] = []
  const callbackSocket = '/nonexistent/hook.sock'
  const invocationId = invocationIdFrom('inv-ready')
  let seq = 0

  function emitEvent<K extends InvocationEventType>(
    event: InvocationEventFor<K>
  ): InvocationEventEnvelope<K>
  function emitEvent(event: InvocationEvent): InvocationEventEnvelope {
    seen.push(event.type)
    return { invocationId, seq: ++seq, time: new Date(0).toISOString(), ...event }
  }

  const events = createAntigravityHookEvents({
    ctx: {
      invocationId,
      clientCapabilities: {},
      emit: (type, payload) => emitEvent({ type, payload }),
      emitEvent,
    },
    env: { HARNESS_BROKER_RUNTIME_ID: 'rt-ready' },
    callbackSocket,
    onReady: (rawType) => {
      seen.push(`ready:${rawType}`)
    },
    onWorkspaceMismatch: () => {},
    onMissedMail: () => {},
  })
  let startedAt = 1_000
  const hook = (event: string, payload: Record<string, unknown>) => {
    startedAt += 300
    return events.accept({
      invocationId,
      runtimeId: 'rt-ready',
      generation: ANTIGRAVITY_HOOK_GENERATION,
      callbackSocket,
      startedAt,
      event,
      payload,
    })
  }
  const brackets = () => seen.filter((type) => /^(ready:|turn\.started)/.test(type))
  return { events, hook, brackets }
}

const OPEN_TURN = { invocationNum: 0, lastUserInput: 'Hi', initialNumSteps: 1 }

// Live max3, neon@voxelworld:T-17224: with a launch prompt agy redrew its status
// from `authenticating` straight to `working`, so no idle status ever came. The
// start timed out and the broker stopped a seat that was already running tools.
test('an opened turn makes the start ready when agy never reports idle', async () => {
  const { events, hook, brackets } = fixture()
  try {
    await hook('StatusLine', { agent_state: 'authenticating' })
    await hook('StatusLine', { agent_state: 'working' })
    await hook('SessionStart', {})
    expect(brackets()).toEqual([])
    await hook('PreInvocation', OPEN_TURN)
    await hook('StatusLine', { agent_state: 'working' })
    await hook('StatusLine', { agent_state: 'idle' })
    expect(brackets()).toEqual(['ready:PreInvocation', 'turn.started'])
  } finally {
    events.close()
  }
})

test('an idle status before the turn still makes the start ready, once', async () => {
  const { events, hook, brackets } = fixture()
  try {
    await hook('StatusLine', { agent_state: 'idle' })
    await hook('PreInvocation', OPEN_TURN)
    expect(brackets()).toEqual(['ready:StatusLine', 'turn.started'])
  } finally {
    events.close()
  }
})
