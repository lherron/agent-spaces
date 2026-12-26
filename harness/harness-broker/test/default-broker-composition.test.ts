import { describe, expect, test } from 'bun:test'
import { createDefaultBroker } from '../src'
import { createNoopDriver } from '../src/drivers/noop-driver'

describe('composable broker CLI', () => {
  test('adds driver factories after the built-in drivers', async () => {
    let factoryCalls = 0
    const broker = createDefaultBroker(undefined, undefined, {
      additionalDrivers: [
        () => {
          factoryCalls += 1
          return createNoopDriver()
        },
      ],
    })

    const hello = await broker.hello({
      clientInfo: { name: 'composition-test' },
      protocolVersions: ['harness-broker/0.2'],
    })

    expect(factoryCalls).toBe(1)
    expect(hello.drivers.map((driver) => driver.kind)).toEqual([
      'codex-app-server',
      'codex-desktop',
      'muse-serve',
      'muse-cli-tmux',
      'arris-resident',
      'claude-code-tmux',
      'claude-code-hrcpty',
      'antigravity-acp',
      'antigravity-cli-hrcpty',
      'muse-cli-hrcpty',
      'noop-driver',
    ])
    for (const retiredDriver of ['codex-cli-tmux', 'pi-tui-tmux', 'pi-sdk']) {
      expect(hello.drivers.map((driver) => driver.kind)).not.toContain(retiredDriver)
    }
  })
})
