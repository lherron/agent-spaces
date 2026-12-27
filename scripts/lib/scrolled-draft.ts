// Private live driver for hrcpty-scrolled-draft.py. Only the installed broker
// uses the tapped socket. Setup keys go directly to the disposable supervisor.
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { BrokerClient } from 'spaces-harness-broker-client'
import type { InvocationEventEnvelope } from 'spaces-harness-broker-protocol'
import {
  type HrcptyCapture,
  connectHrcptyOps,
} from '../../harness/harness-broker/src/runtime/hrcpty'
import { ROW_RECIPES } from './admission-matrix/rows'

const [, , harness, out, brokerPath] = process.argv
assert(out && brokerPath && (harness === 'claude' || harness === 'muse'))
const claude = harness === 'claude'
const kind = claude ? 'claude-code-hrcpty' : 'muse-cli-hrcpty'
const marker = crypto.randomUUID().slice(0, 8)
const [cols, rows] = claude ? [40, 41] : [80, 24]
const name = `draft-check-session-${marker}`
const trace: unknown[] = []
const events: (InvocationEventEnvelope & { observedMs: number })[] = []
const record = (data: object) => trace.push({ ms: performance.now(), ...data })
let covered = false
let dismissing = false
function panelOpen(panel: HrcptyCapture) {
  return /For more help:/.test(panel.text) && /esc to close/.test(panel.text)
}
function promptBack(view: HrcptyCapture) {
  const lines = view.text.split('\n')
  const y = view.cursor.y
  return (
    view.cursor.visible &&
    lines[y]?.trim() === '❯' &&
    lines[y - 1]?.includes(name) &&
    lines[y + 1]?.startsWith('─')
  )
}
let captures = 0
let viewport: HrcptyCapture | undefined

// Forward NDJSON unchanged. Keep only input RPCs, their actual replies and
// the last plain capture returned to the controller before each Enter.
function tap(path: string) {
  return createServer((client) => {
    const upstream = connect(path)
    const pending = new Map<number, string>()
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
    createInterface({ input: client }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line)
      pending.set(id, method)
      if (method === 'input') {
        const bytes = Buffer.from(params.bytes, 'base64').toString()
        record({ id, bytes, covered, ...(bytes === '\r' ? { viewport } : {}) })
        viewport = undefined
        if (covered) {
          client.destroy()
          return
        }
      }
      upstream.write(`${line}\n`)
    })
    createInterface({ input: upstream }).on('line', (line) => {
      const { id, result } = JSON.parse(line)
      const method = pending.get(id)
      pending.delete(id)
      if (method === 'capture' && result?.layout === 'plain-rows') {
        viewport = { ...result, capturedMs: performance.now() }
        captures++
        if (covered && dismissing && promptBack(result) && !panelOpen(result)) {
          record({ dismissed: result })
          covered = false
        }
      }
      if (method === 'input') record({ id, result })
      client.write(`${line}\n`)
    })
  })
}
async function until(check: () => boolean, label: string, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw Error(`timeout ${label}`)
    await Bun.sleep(100)
  }
}
process.env['HRC_PTY_BIN'] ??= join(homedir(), '.bun/install/hrc-runtime-current/bin/hrc-pty')
const recipe = ROW_RECIPES[kind]
assert(recipe)
const plan = await recipe.plan({
  repoRoot: process.cwd(),
  marker,
  hookIpcDir: out,
  timeoutMs: 90000,
  tmuxBin: '',
})
const { spec } = plan.startRequest
const lease = plan.runtime?.terminalSurface
assert(lease?.kind === 'hrcpty')
const dir = dirname(lease.socketPath)
const socketPath = join(dir, 'trace.sock')
const server = tap(lease.socketPath)
let broker: BrokerClient | undefined
let ops: Awaited<ReturnType<typeof connectHrcptyOps>> | undefined
try {
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(socketPath, resolve)
  )
  ops = await connectHrcptyOps(lease.socketPath)
  await ops.call('hello', { token: readFileSync(join(dir, 'attach.token'), 'utf8').trim() })
  const command = spec.process.command
  assert(command)
  record({
    kind,
    marker,
    name,
    cols,
    rows,
    broker: realpathSync(brokerPath),
    pty: realpathSync(process.env['HRC_PTY_BIN']),
    command,
    version: Bun.spawnSync([command, '--version']).stdout.toString().trim(),
    compile: plan.compile,
    renderer: claude ? 'CLAUDE_CODE_NO_FLICKER=1' : 'default',
  })
  // Claude 2.1.358 in primary-screen mode prints the whole draft or
  // clips the divider. Request the scrolling renderer only for this child.
  if (claude) {
    assert(spec.process.lockedEnv)
    spec.process.lockedEnv['CLAUDE_CODE_NO_FLICKER'] = '1'
  }
  broker = await BrokerClient.start({
    command: brokerPath,
    args: ['run', '--transport', 'stdio'],
    cwd: process.cwd(),
  })
  await broker.hello({
    clientInfo: { name: 'scroll', version: '1' },
    protocolVersions: ['harness-broker/0.3'],
    capabilities: { permissionRequests: true },
  })
  broker.onPermissionRequest(async () => ({ decision: 'deny' }))
  const started = await broker.startInvocationFromRequest(plan.startRequest, {
    runtime: { terminalSurface: { ...lease, socketPath } },
  })
  const { invocationId } = started
  const collecting = (async () => {
    for await (const event of started.events)
      events.push({ ...event, observedMs: performance.now() })
  })()
  const finish = async (after: number) => {
    await until(
      () =>
        events
          .slice(after)
          .some((e) => ['turn.completed', 'turn.failed', 'turn.interrupted'].includes(e.type)),
      'turn'
    )
    await Bun.sleep(800)
    assert(events.slice(after).some((e) => e.type === 'turn.completed'))
  }
  await finish(0)
  const key = async (text: string) => {
    const reply = await ops?.call('input', { bytes: Buffer.from(text).toString('base64') })
    assert.equal((reply as { written: number }).written, Buffer.byteLength(text))
    await Bun.sleep(600)
  }
  const slash = async (text: string) => {
    await key(text)
    await key('\r')
    await Bun.sleep(1000)
  }
  if (claude) await slash(`/rename ${name}`)
  await ops.call('resize', { cols, rows })
  await Bun.sleep(1200)
  const send = async (label: string, body: string, help = false) => {
    const after = events.length
    const submissionId = `${label}-${marker}`
    record({ label, submissionId, body })
    const before = captures
    assert(broker)
    const pending = broker.steer({
      invocationId,
      submissionId,
      body,
      origin: { principalRef: 'agent:scroll-check' },
    })
    if (help) {
      // Keep the guard closed until a controller capture proves Esc took effect.
      await Bun.sleep(4000)
      const panel = (await ops?.call('capture', {})) as HrcptyCapture
      record({ panel, coveredCaptures: captures - before })
      assert(captures > before && panelOpen(panel))
      dismissing = true
      await key('\x1b')
      await until(() => !covered, 'named prompt after Help dismissal', 5000)
    }
    const reply = await pending
    assert.equal(reply.admission, 'admitted')
    assert.equal(reply.submissionId, submissionId)
    await finish(after)
  }
  const prompt = (tag: string) => `Use no tools. Reply only ${tag}${marker}.`
  const body = claude
    ? `${Array.from({ length: 90 }, (_, i) => `word${i}`).join(' ')} ${prompt('D')}`
    : [prompt('D'), ...Array.from({ length: 30 }, (_, i) => `${marker} line ${i + 1}`)].join('\n')
  await send('draft', body)
  await send('follow', prompt('F'))
  if (claude) {
    await ops.call('resize', { cols: 100, rows: 41 })
    await Bun.sleep(1000)
    await slash('/help')
    const panel = (await ops.call('capture', {})) as HrcptyCapture
    record({ panel })
    assert(panelOpen(panel))
    covered = true
    await send('help', prompt('H'), true)
  }
  const snapshot = await broker.snapshot({ invocationId })
  assert.equal(snapshot.pendingInputIds.length + snapshot.brokerQueue.length, 0)
  await broker.stop({ invocationId, reason: 'scroll-check' })
  await broker.dispose({ invocationId })
  await collecting
} finally {
  await broker?.close().catch(() => {})
  ops?.close()
  server.close()
  await plan.cleanup()
  assert(!existsSync(lease.socketPath) && !existsSync(spec.process.cwd), 'fixture cleanup failed')
  const selected = events.filter((e) =>
    /^(submission\.|turn\.|user\.message|capture\.warning)/.test(e.type)
  )
  writeFileSync(join(out, `${harness}.json`), JSON.stringify({ trace, events: selected }, null, 2))
}
