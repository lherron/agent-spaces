/**
 * Harness module for Agent Spaces v2
 *
 * Provides the harness adapter pattern for multi-harness support.
 */

export { antigravityAdapter } from './antigravity.js'
export { museHrcptyAdapter } from './muse-hrcpty.js'
export { HarnessRegistry, SessionRegistry } from 'spaces-runtime'
export { ClaudeAdapter, claudeAdapter } from 'spaces-harness-claude'
export { CodexAdapter, codexAdapter } from 'spaces-harness-codex'
export { MuseAdapter, museAdapter } from 'spaces-harness-muse'
export { PiAdapter, piAdapter as agentHarnessAdapter } from 'spaces-harness-pi'

// Re-export types from core
export type {
  ComposedTargetBundle,
  ComposeTargetInput,
  ComposeTargetOptions,
  ComposeTargetResult,
  HarnessAdapter,
  HarnessDetection,
  HarnessId,
  HarnessModelInfo,
  HarnessRunOptions,
  HarnessValidationResult,
  MaterializeSpaceInput,
  MaterializeSpaceOptions,
  MaterializeSpaceResult,
  ResolvedSpaceArtifact,
} from 'spaces-config'

export { DEFAULT_HARNESS, HARNESS_IDS, isHarnessId } from 'spaces-config'

import { ClaudeAdapter, register as registerClaude } from 'spaces-harness-claude'
import { CodexAdapter, codexAdapter } from 'spaces-harness-codex'
import { museAdapter } from 'spaces-harness-muse'
import { piAdapter as agentHarnessAdapter } from 'spaces-harness-pi'
import { HarnessRegistry, SessionRegistry, setSessionRegistry } from 'spaces-runtime'

import { antigravityAdapter } from './antigravity.js'
import { museHrcptyAdapter } from './muse-hrcpty.js'

export const harnessRegistry = new HarnessRegistry()
export const sessionRegistry = new SessionRegistry()

setSessionRegistry(sessionRegistry)

registerClaude({ harnesses: harnessRegistry, sessions: sessionRegistry })
// Same Claude composer and detection, with the selected harness identity intact.
class ClaudeHrcptyAdapter extends ClaudeAdapter {
  override readonly id = 'claude-hrcpty'
}
harnessRegistry.register(new ClaudeHrcptyAdapter())
harnessRegistry.register(agentHarnessAdapter)

// Codex harness adapter registered eagerly (session factory removed — CodexSession
// is constructed directly by consumers via spaces-harness-codex/codex-session).
harnessRegistry.register(codexAdapter)
class CodexHrcptyAdapter extends CodexAdapter {
  override readonly id = 'codex-hrcpty'
}
harnessRegistry.register(new CodexHrcptyAdapter())

// Muse harness adapter registered eagerly (T-08591; no session factory —
// `muse exec` is a one-shot CLI driven through buildRunArgs).
harnessRegistry.register(museHrcptyAdapter)
harnessRegistry.register(museAdapter)
harnessRegistry.register(antigravityAdapter)
harnessRegistry.register({ ...antigravityAdapter, id: 'antigravity' })
