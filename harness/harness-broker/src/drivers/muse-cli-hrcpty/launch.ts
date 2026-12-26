import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BrokerErrorCode } from 'spaces-harness-broker-protocol'
import { BrokerError } from '../../errors'
import { buildProcessEnv } from '../../runtime/env'
import type { HrcptySpawnRequest } from '../../runtime/hrcpty'
import { shellQuote } from '../../runtime/shell-quote'
import { type TmuxHelperLauncher, tmuxHelperCommand } from '../../runtime/tmux-launch-exec'
import type { ChildProcessInvocationSpec, DriverContext } from '../driver'
import { asRecord } from '../hook-json'
import { MUSE_HOOK_EVENTS } from './hook-bridge'

export const MUSE_CLI_HRCPTY_DRIVER_KIND = 'muse-cli-hrcpty'
export const MUSE_HOME_ENV = 'HARNESS_BROKER_MUSE_HOME'
export const HOOK_BIN_DIR_ENV = 'HARNESS_BROKER_HOOK_BIN_DIR'

const DEFAULT_HOOK_BRIDGE_COMMAND = 'harness-broker muse-hook'
const MUSE_HOOK_TIMEOUT_SECONDS = 5

export interface MuseLaunchOptions {
  callbackSocket: string
  runtimeId?: string | undefined
  size: { cols: number; rows: number }
  helperLauncher?: TmuxHelperLauncher | undefined
}

export interface BuiltMuseLaunch {
  spawnRequest: HrcptySpawnRequest
  museHome: string
  museDataDir: string
  gateEnv: Record<string, string | undefined>
  isResume: boolean
}

export function buildMuseHookCommand(options: {
  callbackSocket: string
  invocationId: string
  runtimeId?: string | undefined
  hookBinDir?: string | undefined
  helperLauncher?: TmuxHelperLauncher | undefined
}): string {
  const prefix =
    options.hookBinDir !== undefined && options.hookBinDir.length > 0
      ? `${shellQuote(join(options.hookBinDir, 'harness-broker'))} muse-hook`
      : options.helperLauncher !== undefined
        ? tmuxHelperCommand(options.helperLauncher, 'muse-hook')
        : DEFAULT_HOOK_BRIDGE_COMMAND
  const parts = [
    prefix,
    '--socket',
    shellQuote(options.callbackSocket),
    '--invocation',
    shellQuote(options.invocationId),
    ...(options.runtimeId !== undefined && options.runtimeId.length > 0
      ? ['--runtime', shellQuote(options.runtimeId)]
      : []),
  ]
  return parts.join(' ')
}

/**
 * Read space hooks from `<seat home>/config/muse/settings.json` and append the
 * broker's three hooks (`SessionStart`, `UserPromptSubmit`, `Stop`). Muse's
 * `-c hooks=<json>` replaces `hooks` in `settings.json` instead of merging,
 * so the driver merges them here (spec §5).
 */
export async function mergeMuseHooksFromSettings(
  settingsPath: string,
  hookCommand: string
): Promise<Record<string, unknown>> {
  let existingHooks: Record<string, unknown> = {}
  try {
    const raw = await readFile(settingsPath, 'utf8')
    const parsed = asRecord(JSON.parse(raw))
    existingHooks = asRecord(parsed['hooks'])
  } catch (error) {
    if (!isEnoent(error)) {
      throw new BrokerError(
        BrokerErrorCode.ResourceError,
        `muse-cli-hrcpty could not read settings.json at ${settingsPath}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  const merged: Record<string, unknown> = {}
  for (const [event, entries] of Object.entries(existingHooks)) {
    merged[event] = Array.isArray(entries) ? [...entries] : entries
  }
  for (const event of MUSE_HOOK_EVENTS) {
    const prior = Array.isArray(merged[event]) ? [...(merged[event] as unknown[])] : []
    prior.push({
      hooks: [
        {
          type: 'command',
          command: hookCommand,
          timeout: MUSE_HOOK_TIMEOUT_SECONDS,
        },
      ],
    })
    merged[event] = prior
  }
  return merged
}

/**
 * Add `-c hooks=<json>` to the compiled Muse argv. Inserted before `--` when
 * present so positional prompts following `--` stay intact.
 */
export function appendMuseHooksArg(
  args: readonly string[],
  hooks: Record<string, unknown>
): string[] {
  const hookArgs = ['-c', `hooks=${JSON.stringify(hooks)}`]
  const separatorIndex = args.indexOf('--')
  if (separatorIndex === -1) {
    return [...args, ...hookArgs]
  }
  return [...args.slice(0, separatorIndex), ...hookArgs, ...args.slice(separatorIndex)]
}

export async function buildMuseHrcptyLaunch(
  spec: ChildProcessInvocationSpec,
  ctx: DriverContext,
  options: MuseLaunchOptions
): Promise<BuiltMuseLaunch> {
  const museHome = spec.process.lockedEnv?.[MUSE_HOME_ENV]?.trim()
  if (museHome === undefined || museHome.length === 0) {
    throw new BrokerError(
      BrokerErrorCode.DispatchValidationFailed,
      `muse-cli-hrcpty requires ${MUSE_HOME_ENV} in process.lockedEnv`
    )
  }

  const xdgConfigHome = join(museHome, 'config')
  const xdgDataHome = join(museHome, 'data')
  const settingsPath = join(xdgConfigHome, 'muse', 'settings.json')
  const museDataDir = join(xdgDataHome, 'muse')

  const baseEnv = buildProcessEnv({
    lockedEnv: spec.process.lockedEnv,
    dispatchEnv: ctx.dispatchEnv,
    pathPrepend: spec.process.pathPrepend,
  })
  const spawnEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') spawnEnv[key] = value
  }
  if (spawnEnv['MUSE_NO_AUTO_UPDATE'] === undefined) {
    spawnEnv['MUSE_NO_AUTO_UPDATE'] = '1'
  }
  // Set XDG_CONFIG_HOME and XDG_DATA_HOME last so neither lockedEnv nor
  // dispatchEnv can override the seat's isolated Muse home.
  spawnEnv['XDG_CONFIG_HOME'] = xdgConfigHome
  spawnEnv['XDG_DATA_HOME'] = xdgDataHome

  const gateEnv: Record<string, string | undefined> = {
    ...spawnEnv,
    HARNESS_BROKER_INVOCATION_ID: ctx.invocationId,
    ...(options.runtimeId !== undefined ? { HARNESS_BROKER_RUNTIME_ID: options.runtimeId } : {}),
  }

  const hookBinDir = spec.process.lockedEnv?.[HOOK_BIN_DIR_ENV]?.trim()
  const hookCommand = buildMuseHookCommand({
    callbackSocket: options.callbackSocket,
    invocationId: ctx.invocationId,
    runtimeId: options.runtimeId,
    hookBinDir,
    helperLauncher: options.helperLauncher,
  })
  const mergedHooks = await mergeMuseHooksFromSettings(settingsPath, hookCommand)
  const argv = [spec.process.command, ...appendMuseHooksArg(spec.process.args, mergedHooks)]
  const isResume = spec.continuation !== undefined || spec.process.args[0] === 'resume'

  return {
    spawnRequest: {
      argv,
      cwd: spec.process.cwd,
      env: spawnEnv,
      cols: options.size.cols,
      rows: options.size.rows,
    },
    museHome,
    museDataDir,
    gateEnv,
    isResume,
  }
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}
