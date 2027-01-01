import { dirname } from 'node:path'
import {
  type TmuxHelperLauncher,
  type TmuxLaunchExecInput,
  tmuxHelperRunner,
  writeTmuxLaunchExecFiles,
} from '../../runtime/tmux-launch-exec'
import type { ChildProcessInvocationSpec, DriverContext } from '../driver'
import { shellQuote } from '../tmux-shared'
import { CLAUDE_SESSION_NOTE_ENV } from './hook-bridge'
import { CLAUDE_STATUS_LINE_BRIDGE_ENV, CLAUDE_STATUS_LINE_RECORD } from './status-line'

/**
 * Live hook generation stamped into the launch env (HARNESS_BROKER_HOOK_GENERATION)
 * and used to fence out-of-band hook envelopes. A durable broker restart would
 * bump this; envelopes carrying a stale generation are rejected (T-01794 Phase D).
 * Hook-protocol fence version, NOT the HRC session generation (that is HRC_GENERATION).
 */
export const CLAUDE_HOOK_GENERATION = 1

/** Claude Code hook events the broker overlay subscribes to. */
const HOOK_EVENT_NAMES = [
  'SessionStart',
  'UserPromptSubmit',
  'MessageDisplay',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Notification',
  'SubagentStop',
  'SessionEnd',
] as const

const DEFAULT_HOOK_BRIDGE_COMMAND = 'harness-broker claude-hook'

/**
 * Build the Claude Code `--settings` overlay (H1). Env vars alone do NOT make
 * Claude invoke hooks; the runtime needs an actual `hooks` settings block whose
 * commands POST each hook payload to the broker callback socket. The bridge
 * command reads the hook JSON on stdin and the `HARNESS_BROKER_*` env to build
 * the envelope, then writes it to the callback socket (broker-owned, H3).
 */
export function buildClaudeHookSettingsOverlay(options: {
  callbackSocket: string
  bridgeCommand?: string | undefined
}): { hooks: Record<string, unknown> } {
  const bridge = options.bridgeCommand ?? DEFAULT_HOOK_BRIDGE_COMMAND
  const command = `${bridge} --socket ${shellQuote(options.callbackSocket)}`
  const legacyCommandMarker = `${bridge} --socket ${options.callbackSocket}`
  const decisionCommand = `${toDecisionBridgeCommand(bridge)} --socket ${shellQuote(
    options.callbackSocket
  )} --legacy-command ${shellQuote(legacyCommandMarker)}`
  const matchAll = ['PreToolUse', 'PostToolUse']
  const hooks: Record<string, unknown> = {}
  for (const event of HOOK_EVENT_NAMES) {
    const entry: Record<string, unknown> = {
      hooks: [
        {
          type: 'command',
          command: event === 'Stop' || event === 'PostToolUse' ? decisionCommand : command,
        },
      ],
    }
    if (matchAll.includes(event)) {
      entry['matcher'] = '*'
    }
    hooks[event] = [entry]
  }
  return { hooks }
}

/**
 * The command line the materialized statusline.sh pipes Claude Code's
 * statusLine input through (T-10929): the same hook bridge, naming the record
 * `StatusLine` because the payload carries no `hook_event_name` of its own.
 */
export function buildClaudeStatusLineBridgeCommand(options: {
  callbackSocket: string
  bridgeCommand?: string | undefined
}): string {
  const bridge = options.bridgeCommand ?? DEFAULT_HOOK_BRIDGE_COMMAND
  return `${bridge} --socket ${shellQuote(options.callbackSocket)} --event ${CLAUDE_STATUS_LINE_RECORD}`
}

function toDecisionBridgeCommand(bridgeCommand: string): string {
  return bridgeCommand.replace(/\bclaude-hook\b/, 'claude-hook-decision')
}

export interface ClaudeLaunchHookEnv {
  invocationId: string
  runtimeId?: string | undefined
  callbackSocket: string
  bridgeCommand?: string | undefined
  helperLauncher?: TmuxHelperLauncher | undefined
}

/**
 * The Claude process every terminal host launches: the hook settings overlay
 * merged into `--settings` and the `HARNESS_BROKER_*` env. The tmux route
 * writes it to a launch artifact for its pane runner; the hrcpty route passes
 * it to hrc-pty's `spawn`.
 */
export async function buildClaudeLaunchInput(
  spec: ChildProcessInvocationSpec,
  ctx: DriverContext,
  hookEnv: ClaudeLaunchHookEnv
): Promise<TmuxLaunchExecInput> {
  const env = {
    ...spec.process.lockedEnv,
    ...(ctx.dispatchEnv ?? {}),
    HARNESS_BROKER_INVOCATION_ID: hookEnv.invocationId,
    HARNESS_BROKER_CALLBACK_SOCKET: hookEnv.callbackSocket,
    HARNESS_BROKER_HOOK_EVENTS: HOOK_EVENT_NAMES.join(','),
    HARNESS_BROKER_HOOK_GENERATION: String(CLAUDE_HOOK_GENERATION),
    [CLAUDE_STATUS_LINE_BRIDGE_ENV]: buildClaudeStatusLineBridgeCommand(hookEnv),
    ...(hookEnv.runtimeId !== undefined ? { HARNESS_BROKER_RUNTIME_ID: hookEnv.runtimeId } : {}),
    ...(spec.launch?.sessionNote !== undefined && spec.continuation !== undefined
      ? {
          [CLAUDE_SESSION_NOTE_ENV]: JSON.stringify({
            sessionId: spec.continuation.key,
            note: spec.launch.sessionNote,
          }),
        }
      : {}),
  }
  const launchArgs = await buildArgsWithMergedSettings(spec.process.args, hookEnv)
  return {
    argv: [spec.process.command, ...launchArgs],
    cwd: spec.process.cwd,
    env,
    pathPrepend: spec.process.pathPrepend,
    ...(spec.launch !== undefined ? { prompts: spec.launch } : {}),
  }
}

export async function buildClaudeLaunchCommandLine(
  spec: ChildProcessInvocationSpec,
  ctx: DriverContext,
  hookEnv: ClaudeLaunchHookEnv
): Promise<string> {
  const launch = await writeTmuxLaunchExecFiles(
    `${hookEnv.callbackSocket}.claude`,
    { ...(await buildClaudeLaunchInput(spec, ctx, hookEnv)), claudeSetupToken: true },
    hookEnv.helperLauncher !== undefined
      ? { runner: tmuxHelperRunner(hookEnv.helperLauncher, 'tmux-launch') }
      : {}
  )
  return launch.commandLine
}

async function buildArgsWithMergedSettings(
  args: string[],
  hookEnv: { callbackSocket: string; bridgeCommand?: string | undefined }
): Promise<string[]> {
  const separatorIndex = args.indexOf('--')
  const preSeparatorArgs = separatorIndex === -1 ? args : args.slice(0, separatorIndex)
  const postSeparatorArgs = separatorIndex === -1 ? [] : args.slice(separatorIndex)
  const durableSettingsPaths: string[] = []
  const cleanedPreSeparatorArgs: string[] = []

  for (let i = 0; i < preSeparatorArgs.length; i += 1) {
    const arg = preSeparatorArgs[i]
    if (arg === undefined) continue
    if (arg === '--settings') {
      const settingsPath = preSeparatorArgs[i + 1]
      if (settingsPath !== undefined) {
        durableSettingsPaths.push(settingsPath)
        i += 1
      }
      continue
    }
    cleanedPreSeparatorArgs.push(arg)
  }

  const mergedSettingsPath = await writeMergedSettingsFile(durableSettingsPaths, hookEnv)
  return [...cleanedPreSeparatorArgs, '--settings', mergedSettingsPath, ...postSeparatorArgs]
}

async function writeMergedSettingsFile(
  durableSettingsPaths: string[],
  hookEnv: { callbackSocket: string; bridgeCommand?: string | undefined }
): Promise<string> {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises')
  const mergedSettings: Record<string, unknown> = {}
  for (const settingsPath of durableSettingsPaths) {
    const raw = await readFile(settingsPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    Object.assign(mergedSettings, parsed)
  }
  Object.assign(
    mergedSettings,
    buildClaudeHookSettingsOverlay({
      callbackSocket: hookEnv.callbackSocket,
      bridgeCommand: hookEnv.bridgeCommand,
    })
  )

  const settingsPath = `${hookEnv.callbackSocket}.settings.json`
  await mkdir(dirname(settingsPath), { recursive: true })
  await writeFile(settingsPath, JSON.stringify(mergedSettings, null, 2), 'utf8')
  return settingsPath
}
