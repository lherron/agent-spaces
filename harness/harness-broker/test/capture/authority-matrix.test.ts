import { describe, expect, test } from 'bun:test'
import type { EventFamily, EvidenceAuthority } from 'spaces-harness-broker-protocol'
import { createPiSdkDriver } from '../../../harness-broker-pi-sdk/src/driver'
import { PI_SDK_AUTHORITY } from '../../../harness-broker-pi-sdk/src/evidence-authority'
import { createDefaultBroker } from '../../src/default-broker'
import { createClaudeDesktopDriver } from '../../src/drivers/claude-desktop/driver'
import { createDefaultCodexCliTmuxDriver } from '../../src/drivers/codex-cli-tmux/driver'
import type { Driver } from '../../src/drivers/driver'
import {
  ANTIGRAVITY_ACP_AUTHORITY,
  ANTIGRAVITY_CLI_HRCPTY_AUTHORITY,
  ARRIS_RESIDENT_AUTHORITY,
  CLAUDE_CODE_HRCPTY_AUTHORITY,
  CLAUDE_CODE_TMUX_AUTHORITY,
  CLAUDE_DESKTOP_AUTHORITY,
  CODEX_APP_SERVER_AUTHORITY,
  CODEX_CLI_TMUX_AUTHORITY,
  CODEX_DESKTOP_AUTHORITY,
  MUSE_CLI_HRCPTY_AUTHORITY,
  MUSE_CLI_TMUX_AUTHORITY,
  MUSE_SERVE_AUTHORITY,
  PI_TUI_TMUX_AUTHORITY,
} from '../../src/drivers/evidence-authority'
import { createDefaultPiTuiTmuxDriver } from '../../src/drivers/pi-tui-tmux/driver'

/** Every driver that declares a matrix. */
const DECLARED: Record<string, Record<EventFamily, EvidenceAuthority>> = {
  'claude-code-tmux': CLAUDE_CODE_TMUX_AUTHORITY,
  'claude-code-hrcpty': CLAUDE_CODE_HRCPTY_AUTHORITY,
  'antigravity-acp': ANTIGRAVITY_ACP_AUTHORITY,
  'antigravity-cli-hrcpty': ANTIGRAVITY_CLI_HRCPTY_AUTHORITY,
  'codex-cli-tmux': CODEX_CLI_TMUX_AUTHORITY,
  'codex-app-server': CODEX_APP_SERVER_AUTHORITY,
  'muse-serve': MUSE_SERVE_AUTHORITY,
  'muse-cli-tmux': MUSE_CLI_TMUX_AUTHORITY,
  'muse-cli-hrcpty': MUSE_CLI_HRCPTY_AUTHORITY,
  'codex-desktop': CODEX_DESKTOP_AUTHORITY,
  'claude-desktop': CLAUDE_DESKTOP_AUTHORITY,
  'arris-resident': ARRIS_RESIDENT_AUTHORITY,
  'pi-tui-tmux': PI_TUI_TMUX_AUTHORITY,
  'pi-sdk': PI_SDK_AUTHORITY,
}

describe('broker hello: driver evidence authority', () => {
  test('no shipped driver advertises provider authority over broker-owned families', async () => {
    // No provider reports admission, supervision, invocation lifecycle or the
    // terminal-surface lease. A driver claiming otherwise would be declaring an
    // authority it cannot have. Read off the LIVE broker's hello, which is what
    // a consumer sees, for every built-in driver plus the composed ones.
    const broker = createDefaultBroker(undefined, undefined, {
      additionalDrivers: [
        () =>
          createClaudeDesktopDriver({
            sessionId: 'test-session',
            claudeHome: '/nonexistent-claude-home',
          }),
        () => createDefaultCodexCliTmuxDriver(),
        () => createDefaultPiTuiTmuxDriver(),
        // The SDK resolves the published broker type while this test imports the
        // same implementation from source; their private DispatchEnv brands
        // have distinct TypeScript identities despite sharing the runtime API.
        () => createPiSdkDriver() as unknown as Driver,
      ],
    })
    const hello = await broker.hello({
      clientInfo: { name: 'authority-matrix-test' },
      protocolVersions: ['harness-broker/0.2'],
    })
    expect(hello.drivers.map((driver) => driver.kind).sort()).toEqual(Object.keys(DECLARED).sort())
    for (const summary of hello.drivers) {
      const matrix = summary.evidenceAuthority
      expect(matrix).toEqual(DECLARED[summary.kind])
      expect({
        driver: summary.kind,
        admission: matrix?.['input-admission'],
        supervision: matrix?.['turn-supervision'],
        lifecycle: matrix?.['invocation-lifecycle'],
        surface: matrix?.['terminal-surface'],
      }).toEqual({
        driver: summary.kind,
        admission: 'broker',
        supervision: 'broker',
        lifecycle: 'broker',
        surface: 'broker',
      })
    }
  })
})
