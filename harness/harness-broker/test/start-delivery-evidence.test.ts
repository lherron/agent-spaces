import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import type {
  HarnessInvocationSpec,
  InvocationInput,
  InvocationStartErrorData,
} from 'spaces-harness-broker-protocol'
import { createBroker } from '../src/broker'
import { registerBrokerMethods } from '../src/broker-methods'
import { createCodexAppServerDriver } from '../src/drivers/codex-app-server/driver'
import type { Driver } from '../src/drivers/driver'
import { createProtocolServer } from '../src/protocol-server'
import { inputIdFrom, invocationIdFrom } from './ids'

const fixtureDir = join(import.meta.dir, 'fixtures/fake-codex')

const spec = (scenario: string, startupTimeoutMs = 5000): HarnessInvocationSpec => ({
  specVersion: 'harness-broker.invocation/v1',
  invocationId: invocationIdFrom(`inv_evidence_${scenario.replaceAll('-', '_')}`),
  harness: { frontend: 'codex', provider: 'openai', driver: 'codex-app-server' },
  process: {
    command: process.execPath,
    args: [join(fixtureDir, `${scenario}.ts`)],
    cwd: process.cwd(),
    harnessTransport: { kind: 'jsonrpc-stdio' },
    limits: { startupTimeoutMs, turnTimeoutMs: 5000, stopGraceMs: 250 },
  },
  interaction: { mode: 'headless', turnConcurrency: 'single', inputQueue: 'none' },
  driver: {
    kind: 'codex-app-server',
    resumeFallback: 'start-fresh',
    permissionPolicy: { mode: 'deny' },
  },
})

const initialInput: InvocationInput = {
  inputId: inputIdFrom('input_evidence'),
  kind: 'user',
  content: [{ type: 'text', text: 'First message.' }],
}

/** The error a JSON-RPC client reads back from one failing `invocation.start`. */
async function startError(
  startRequest: unknown,
  driver: Driver = createCodexAppServerDriver()
): Promise<{
  code: number
  message: string
  data?: InvocationStartErrorData & Record<string, unknown>
}> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const server = createProtocolServer({ stdin, stdout, stderr: new PassThrough() })
  registerBrokerMethods(server, createBroker({ drivers: [driver], onEvent: () => {} }))
  void server.start()
  const lines = createInterface({ input: stdout })
  const params = { startRequest }
  stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 'start', method: 'invocation.start', params })}\n`
  )
  for await (const line of lines) {
    const frame = JSON.parse(line)
    if (frame.id !== 'start') continue
    stdin.end()
    return frame.error
  }
  throw new Error('no answer to invocation.start')
}

/** The Codex driver, except that its start fails as a launched harness can. */
const failingStart = (): Driver => ({
  ...createCodexAppServerDriver(),
  start: async () => {
    throw new Error('the harness died after launch')
  },
})

const launched = { ...spec('start-fresh-turn'), launch: { initialPrompt: 'First message.' } }

describe('a refused invocation.start says whether its message was written', () => {
  test('possibly written once Codex was sent the turn', async () => {
    const error = await startError({ spec: spec('turn-start-error'), initialInput })
    expect(error.message).toContain('turn start exploded')
    expect(error.data?.deliveryEvidence).toBe('possibly_written')
  })

  test('not written when the harness never finished starting', async () => {
    const timedOut = await startError({ spec: spec('slow-startup', 50), initialInput })
    expect(timedOut.message).toContain('Startup timed out')
    expect(timedOut.data?.deliveryEvidence).toBe('not_written')
  })

  test('not written when the request was refused outright, keeping its data', async () => {
    const invalid = await startError({ initialInput })
    expect(invalid.code).toBe(-32602)
    expect(invalid.data).toMatchObject({
      deliveryEvidence: 'not_written',
      issues: expect.any(Array),
    })

    const unavailable = { ...failingStart(), unavailableReason: () => 'not on this machine' }
    expect((await startError({ spec: launched }, unavailable)).data).toEqual({
      deliveryEvidence: 'not_written',
      driverKind: 'codex-app-server',
    })
  })

  test('a prompt in the launch may be written as soon as the driver starts', async () => {
    expect((await startError({ spec: launched }, failingStart())).data).toEqual({
      deliveryEvidence: 'possibly_written',
    })
  })
})
