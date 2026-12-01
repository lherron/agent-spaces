import { readFile } from 'node:fs/promises'
import type { DriverContext } from '../driver'
import { asRecord, getString } from '../hook-json'
import { type AcpRpcClient, AcpRpcError } from './rpc-client'

export async function openAgySession(options: {
  rpc: AcpRpcClient
  cwd: string
  ctx: DriverContext
  driver: Record<string, unknown>
  continuation?: string | undefined
}): Promise<string> {
  const { rpc, cwd, ctx, driver, continuation } = options
  const file = getString(driver, 'systemPromptFile')
  const append = file === undefined ? '' : await readFile(file, 'utf8')
  await rpc.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }).response
  const params = { cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append } } } }
  let sessionId = continuation
  let session: Record<string, unknown> | undefined
  if (sessionId !== undefined) {
    try {
      session = await rpc.request('session/resume', { ...params, sessionId }).response
    } catch (error) {
      if (
        !(error instanceof AcpRpcError) ||
        error.code !== -32002 ||
        driver['resumeFallback'] === 'fail'
      ) {
        throw error
      }
      ctx.emit('driver.notice', {
        code: 'continuation_missing',
        message: 'Antigravity conversation is missing. Starting a fresh conversation.',
      })
      sessionId = undefined
    }
  }
  if (session === undefined) {
    session = await rpc.request('session/new', params).response
    sessionId = getString(session, 'sessionId')
  }
  if (!sessionId) throw new Error('ACP did not return a session id')
  for (const [configId, value] of [
    ['model', getString(driver, 'model')],
    ['thought_level', getString(driver, 'reasoningEffort')],
  ]) {
    if (value === undefined) continue
    const configs = session['configOptions']
    if (
      Array.isArray(configs) &&
      configs
        .map(asRecord)
        .some((config) => config['id'] === configId && config['currentValue'] === value)
    )
      continue
    session = await rpc.request('session/set_config_option', { sessionId, configId, value })
      .response
  }
  return sessionId
}

export function observeAgyStderr(ctx: DriverContext, line: string): void {
  if (!line.trim()) return
  ctx.emit('driver.notice', {
    code: 'antigravity_stderr',
    message: line.slice(0, 4096),
  })
}
