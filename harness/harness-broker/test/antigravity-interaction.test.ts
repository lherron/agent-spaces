import { expect, test } from 'bun:test'
import type {
  InputId,
  InvocationEvent,
  InvocationEventEnvelope,
  InvocationEventFor,
  InvocationEventType,
  TurnId,
} from 'spaces-harness-broker-protocol'
import { createAntigravityInteraction } from '../src/drivers/antigravity-shared/interaction'
import {
  type DriverContext,
  deliveryEvidenceOf,
  steerRequiresOwnTurnOf,
} from '../src/drivers/driver'
import { invocationIdFrom } from './ids'

function fixture(event: string, sessionNote?: string) {
  const turn = { id: 'turn_test' as TurnId, latestHook: { event, startedAt: 1 } }
  const invocationId = invocationIdFrom('inv_antigravity_interaction')
  const emitted: InvocationEvent[] = []

  function emitEvent<K extends InvocationEventType>(
    event: InvocationEventFor<K>
  ): InvocationEventEnvelope<K>
  function emitEvent(event: InvocationEvent): InvocationEventEnvelope {
    emitted.push(event)
    return { invocationId, seq: emitted.length, time: new Date(0).toISOString(), ...event }
  }

  const ctx: DriverContext = {
    invocationId,
    clientCapabilities: {},
    emit: (type, payload) => emitEvent({ type, payload }),
    emitEvent,
  }
  const interaction = createAntigravityInteraction({
    ctx,
    env: {},
    transcript: { nextStep: 5 },
    isClosed: () => false,
    active: () => turn,
    isIdle: () => false,
    onMissedMail: () => {},
    emitSteerMessage: true,
    sessionNote,
  })
  return { turn, interaction, emitted }
}

test.each(['PreInvocation', 'Stop'] as const)(
  '%s settles the held steer only on its matching transcript row',
  async (route) => {
    const { turn, interaction, emitted } = fixture(route)
    const inputId = 'input_steer' as InputId
    const landing = interaction.holdSteer('follow-up', inputId)
    const row =
      route === 'PreInvocation'
        ? {
            type: 'USER_INPUT',
            source: 'SYSTEM_SDK',
            content: '<USER_REQUEST>\nfollow-up\n</USER_REQUEST>',
          }
        : {
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            content:
              '\n<SYSTEM_MESSAGE>\nStop hook blocked termination: follow-up\n</SYSTEM_MESSAGE>',
          }
    const reply =
      route === 'PreInvocation'
        ? await interaction.preInvocation({ initialNumSteps: 5 }, turn)
        : await interaction.decideStop({}, turn, 1)
    expect(reply).toEqual(
      route === 'PreInvocation'
        ? { injectSteps: [{ userMessage: 'follow-up' }] }
        : { decision: 'continue', reason: 'follow-up' }
    )
    interaction.observeRow(turn, { ...row, step: 4 }, {})
    expect(emitted).toEqual([])
    interaction.observeRow(turn, { ...row, step: 5 }, {})
    await landing
    interaction.observeRow(turn, { ...row, step: 6 }, {})
    expect(emitted).toEqual([
      { type: 'user.message', payload: { content: 'follow-up', turnId: turn.id, inputId } },
      { type: 'submission.absorbed', payload: { submissionId: inputId, turnId: turn.id } },
    ])
  }
)

test('a resume note goes in with the first prompt only', async () => {
  const { turn, interaction } = fixture('PreInvocation', 'Generation 181 ran in between.')
  expect(await interaction.preInvocation({ invocationNum: 0 }, turn)).toEqual({
    injectSteps: [{ ephemeralMessage: 'Generation 181 ran in between.' }],
  })
  expect(await interaction.preInvocation({ invocationNum: 0 }, turn)).toEqual({})
})

test.each([false, true])('steer write evidence when the turn ends, handout=%s', async (handout) => {
  const { turn, interaction, emitted } = fixture('PreInvocation')
  const result = interaction.holdSteer('follow-up', undefined).catch((error: unknown) => error)
  if (handout) await interaction.preInvocation({}, turn)
  interaction.takeSteer()()
  const error = await result
  expect(steerRequiresOwnTurnOf(error)).toBe(true)
  expect(deliveryEvidenceOf(error)).toBe(handout ? 'possibly_written' : 'not_written')
  expect(emitted).toEqual([])
})
