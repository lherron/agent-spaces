import {
  expectMethod,
  framed,
  initializeAndReadThreadRequest,
} from '../../../src/testing/fake-codex-app-server'

// Codex reads the whole turn/start, message included, and then refuses it.
const io = framed()
const thread = await initializeAndReadThreadRequest(io, 'thread/start')
io.respond(thread, { threadId: 'thread_turn_start_error' })

const turn = await expectMethod(io, 'turn/start')
io.reject(turn, -32000, 'turn start exploded')

await new Promise(() => {})
