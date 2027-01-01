import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHostWake } from '../../../src/drivers/codex-desktop/host-wake'
import { waitFor } from './observer-harness'

test('retries a queued wake, selects the owning home, and releases the subscription on settlement', async () => {
  const daemonDirectory = mkdtempSync('/tmp/desktop-wake-')
  const codexHome = join(daemonDirectory, 'home')
  const threadId = 'desktop-thread'
  const diagnostics: string[] = []
  const methods: string[] = []
  const resumes: unknown[] = []
  let rejectResume = true
  let ownerConnections = 0
  const wake = createHostWake((reason) => diagnostics.push(reason), {
    daemonDirectory,
    retryMs: 25,
  })

  function serve(name: string, home: string) {
    return Bun.serve({
      unix: join(daemonDirectory, name),
      fetch(request, server) {
        if (server.upgrade(request)) return
        return new Response('WebSocket required', { status: 400 })
      },
      websocket: {
        open() {
          if (home === codexHome) ownerConnections++
        },
        message(ws, raw) {
          const { id, method, params } = JSON.parse(String(raw))
          if (home === codexHome) methods.push(method)
          if (method === 'initialize') ws.send(JSON.stringify({ id, result: { codexHome: home } }))
          if (method === 'thread/resume') {
            resumes.push(params)
            ws.send(
              JSON.stringify(
                rejectResume
                  ? { id, error: { code: -32000, message: 'fixture refused resume' } }
                  : { id, result: {} }
              )
            )
          }
        },
        close() {
          if (home === codexHome) ownerConnections--
        },
      },
    })
  }

  const otherHost = serve('other', join(daemonDirectory, 'other-home'))
  let ownerHost: ReturnType<typeof serve> | undefined
  try {
    writeFileSync(join(daemonDirectory, 'other.lock'), '')
    wake.start({ codexHome, threadId })
    await waitFor(() => diagnostics.length === 1)
    await delay(75)
    expect(diagnostics).toHaveLength(1)
    expect(resumes).toHaveLength(0)

    ownerHost = serve('owner', codexHome)
    await waitFor(() => resumes.length >= 2)
    expect(diagnostics).toHaveLength(2)
    expect(diagnostics[1]).toContain('fixture refused resume')
    const failureCount = resumes.length
    rejectResume = false
    wake.start({ codexHome, threadId })
    await waitFor(() => resumes.length > failureCount)
    await delay(75)
    expect(resumes).toHaveLength(failureCount + 1)
    expect(resumes.at(-1)).toEqual({
      threadId,
      history: null,
      path: null,
      excludeTurns: true,
    })
    expect(new Set(methods)).toEqual(new Set(['initialize', 'initialized', 'thread/resume']))
    expect(ownerConnections).toBe(1)

    wake.stop()
    await waitFor(() => ownerConnections === 0)
    await delay(75)
    expect(resumes).toHaveLength(failureCount + 1)
    expect(diagnostics).toHaveLength(2)
  } finally {
    wake.stop()
    ownerHost?.stop(true)
    otherHost.stop(true)
    rmSync(daemonDirectory, { recursive: true })
  }
})
