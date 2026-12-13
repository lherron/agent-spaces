/**
 * `aspd serve`: the release entrypoint's command surface. Binds the release
 * the payload runs from, serves it on the socket, and retires on SIGTERM or
 * SIGINT. aspd is a supervised daemon: every line it writes is L2.
 */
import { isAbsolute } from 'node:path'
import { configureUsageMetricsHost, usageMetrics } from 'spaces-config/usage-metrics'
import type { AspReleaseIdentity } from 'spaces-harness-broker-protocol'
import { type AspdLogLevel, createAspdFileLog, formatAspdLogLine } from './log.js'
import { aspdVarRoot, createAspdService, resolveAspdReleaseBinding } from './release.js'
import { startAspdServer } from './server.js'

export interface RunAspdCliOptions {
  releaseIdentity?: AspReleaseIdentity | undefined
}

const ASPD_USAGE = `aspd serve --socket <absolute-path> [--log <absolute-path>] [--release-root <absolute-path>]${
  process.platform === 'win32'
    ? ' [--stop-on-stdin-eof] [--asp-home <absolute-path>] [--agents-root <absolute-path>]'
    : ''
}`

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

/** `aspd serve --socket <path> [--log <path>] [--release-root <path>]`. */
export async function runAspdCli(args: string[], options: RunAspdCliOptions): Promise<void> {
  // Even a refused invocation is an L2 line on stderr (the supervisor's file).
  const refuseUsage = (): never => {
    process.stderr.write(
      `${formatAspdLogLine('error', 'aspd', 'aspd.usage', { usage: ASPD_USAGE, args })}\n`
    )
    process.exit(1)
  }
  const [command, ...rest] = args
  if (command !== 'serve') refuseUsage()
  const socketPath = flagValue(rest, '--socket')
  const logPath = flagValue(rest, '--log')
  const releaseRoot = flagValue(rest, '--release-root') ?? process.env['ASP_RELEASE_ROOT']
  if (
    socketPath === undefined ||
    !isAbsolute(socketPath) ||
    (rest.includes('--log') && (logPath === undefined || !isAbsolute(logPath))) ||
    (releaseRoot !== undefined && !isAbsolute(releaseRoot))
  ) {
    refuseUsage()
  }
  // The keeper launches the executable directly from Explorer's environment.
  if (process.platform === 'win32') {
    for (const [flag, key] of [
      ['--asp-home', 'ASP_HOME'],
      ['--agents-root', 'ASP_AGENTS_ROOT'],
    ] as const) {
      if (!rest.includes(flag)) continue
      const value = flagValue(rest, flag)
      if (!value || !isAbsolute(value)) return refuseUsage()
      process.env[key] = value
    }
  }
  const fileLog = logPath === undefined ? undefined : createAspdFileLog({ path: logPath })
  const log = fileLog
    ? (line: string) => fileLog.write(line)
    : (line: string) => process.stderr.write(`${line}\n`)
  // Lifecycle lines also go synchronously to stderr (the supervisor's file),
  // so starts, exits and fatal errors stay visible there.
  const lifecycle = (level: AspdLogLevel, event: string, fields: Record<string, unknown>) => {
    const line = formatAspdLogLine(level, 'aspd', event, fields)
    process.stderr.write(`${line}\n`)
    fileLog?.write(line)
  }
  if (fileLog) process.on('exit', () => fileLog.flushSync())
  const fatal = (error: unknown): never => {
    lifecycle('error', 'aspd.fatal', {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
    process.exit(1)
  }
  process.on('uncaughtException', fatal)
  process.on('unhandledRejection', fatal)
  try {
    const binding = resolveAspdReleaseBinding(
      options.releaseIdentity,
      process.execPath,
      releaseRoot
    )
    // Metrics warnings are L2 lines in aspd's own log, never raw stderr text.
    configureUsageMetricsHost({
      product: `aspd/${binding.identity.releaseId}`,
      varRoot: aspdVarRoot(binding.releaseRoot),
      warn: (event, data) => log(formatAspdLogLine('warn', 'metrics', event, data)),
    })
    const server = await startAspdServer({
      socketPath: socketPath as string,
      service: createAspdService(binding),
      log,
      releaseIdentity: binding.identity,
      metrics: usageMetrics('aspd'),
    })
    lifecycle('info', 'aspd.serving', {
      release: binding.identity.releaseId,
      sourceCommit: binding.identity.sourceCommit,
      socket: socketPath,
      pid: process.pid,
      ...(logPath !== undefined ? { log: logPath } : {}),
    })
    let retiring = false
    const retire = (): void => {
      if (retiring) return
      retiring = true
      void server.retire().then(async () => {
        lifecycle('info', 'aspd.exit', { release: binding.identity.releaseId })
        await fileLog?.close()
        process.exit(0)
      })
    }
    process.on('SIGTERM', retire)
    process.on('SIGINT', retire)
    if (process.platform === 'win32' && rest.includes('--stop-on-stdin-eof')) {
      process.stdin.once('end', retire).resume()
    }
  } catch (error) {
    // A startup failure (release binding, socket already served) is fatal too.
    fatal(error)
  }
}
