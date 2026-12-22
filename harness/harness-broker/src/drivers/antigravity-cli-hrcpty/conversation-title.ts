import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const CONVERSATION_TITLE_ENV = 'HARNESS_BROKER_CONVERSATION_TITLE'
const DEFAULT_RECHECK_DELAY_MS = 3_000
const REQUEST_TIMEOUT_MS = 2_000

export type AntigravityDaemonEndpoint = {
  pid?: number | undefined
  httpPort: number
  csrfToken: string
}

export type AntigravityTitleSync = {
  onConversation(conversationId: string): void
  onTurnCompleted(conversationId: string): void
  close(): void
}

export function extractGeminiDir(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg.startsWith('--gemini_dir=') || arg.startsWith('--gemini-dir=')) {
      const value = arg.slice(arg.indexOf('=') + 1)
      if (value.length > 0) return value
    } else if (arg === '--gemini_dir' || arg === '--gemini-dir') {
      const next = args[i + 1]
      if (next !== undefined && next.length > 0) return next
    }
  }
  return undefined
}

export async function readAntigravityDaemonEndpoint(
  geminiDir: string,
  childPid?: number
): Promise<AntigravityDaemonEndpoint | undefined> {
  const daemonDir = join(geminiDir, 'antigravity-cli', 'daemon')
  let entries: string[]
  try {
    entries = await readdir(daemonDir)
  } catch {
    return undefined
  }
  const candidates: Array<{ endpoint: AntigravityDaemonEndpoint; mtimeMs: number }> = []
  for (const name of entries) {
    if (!name.startsWith('cli_') || !name.endsWith('.json')) continue
    const filePath = join(daemonDir, name)
    try {
      const [raw, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const httpPort = parsed['httpPort']
      const csrfToken = parsed['csrfToken']
      const pid = parsed['pid']
      if (
        typeof httpPort === 'number' &&
        Number.isInteger(httpPort) &&
        httpPort > 0 &&
        typeof csrfToken === 'string' &&
        csrfToken.length > 0
      ) {
        candidates.push({
          endpoint: {
            pid: typeof pid === 'number' ? pid : undefined,
            httpPort,
            csrfToken,
          },
          mtimeMs: info.mtimeMs,
        })
      }
    } catch {
      // Ignore transient or unreadable daemon metadata files.
    }
  }
  if (candidates.length === 0) return undefined
  if (childPid !== undefined) {
    const exact = candidates.find((candidate) => candidate.endpoint.pid === childPid)
    if (exact !== undefined) return exact.endpoint
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0]?.endpoint
}

async function callConversationService(
  endpoint: AntigravityDaemonEndpoint,
  method: 'GetConversation' | 'UpdateConversation',
  body: Record<string, unknown>,
  fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(
    `http://127.0.0.1:${endpoint.httpPort}/product.v1.ConversationService/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': endpoint.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  )
  if (!response.ok) {
    throw new Error(`${method} returned HTTP ${response.status}`)
  }
  return (await response.json()) as Record<string, unknown>
}

export async function ensureAntigravityConversationTitle(options: {
  geminiDir: string
  conversationId: string
  title: string
  childPid?: number | undefined
  fetchImpl?: typeof fetch | undefined
}): Promise<'already-set' | 'updated' | 'no-endpoint'> {
  const endpoint = await readAntigravityDaemonEndpoint(options.geminiDir, options.childPid)
  if (endpoint === undefined) return 'no-endpoint'
  const fetchImpl = options.fetchImpl ?? fetch
  const current = await callConversationService(
    endpoint,
    'GetConversation',
    { conversationId: options.conversationId },
    fetchImpl
  )
  const annotations = current['annotations']
  if (
    annotations !== null &&
    typeof annotations === 'object' &&
    !Array.isArray(annotations) &&
    (annotations as Record<string, unknown>)['title'] === options.title
  ) {
    return 'already-set'
  }
  await callConversationService(
    endpoint,
    'UpdateConversation',
    {
      conversationId: options.conversationId,
      annotations: { title: options.title },
    },
    fetchImpl
  )
  return 'updated'
}

const NOOP_TITLE_SYNC: AntigravityTitleSync = {
  onConversation() {},
  onTurnCompleted() {},
  close() {},
}

export function createAntigravityTitleSync(options: {
  geminiDir: string | undefined
  title: string | undefined
  getChildPid?: (() => number | undefined) | undefined
  recheckDelayMs?: number | undefined
  fetchImpl?: typeof fetch | undefined
  onDiagnostic?: ((message: string) => void) | undefined
}): AntigravityTitleSync {
  const { geminiDir, title } = options
  if (!geminiDir || !title) return NOOP_TITLE_SYNC
  const resolvedGeminiDir: string = geminiDir
  const resolvedTitle: string = title
  const recheckDelayMs = options.recheckDelayMs ?? DEFAULT_RECHECK_DELAY_MS
  let closed = false
  let activeConversationId: string | undefined
  let completedTurns = 0
  let recheckTimer: ReturnType<typeof setTimeout> | undefined
  let queue = Promise.resolve()

  function clearTimer(): void {
    if (recheckTimer !== undefined) {
      clearTimeout(recheckTimer)
      recheckTimer = undefined
    }
  }

  function enqueue(conversationId: string): void {
    queue = queue.then(async () => {
      if (closed || activeConversationId !== conversationId) return
      try {
        await ensureAntigravityConversationTitle({
          geminiDir: resolvedGeminiDir,
          conversationId,
          title: resolvedTitle,
          childPid: options.getChildPid?.(),
          fetchImpl: options.fetchImpl,
        })
      } catch (error) {
        if (!closed) {
          options.onDiagnostic?.(
            `Antigravity conversation title sync skipped for ${conversationId}: ${String(error)}`
          )
        }
      }
    })
  }

  return {
    onConversation(conversationId: string): void {
      if (closed || activeConversationId === conversationId) return
      clearTimer()
      activeConversationId = conversationId
      completedTurns = 0
      enqueue(conversationId)
    },
    onTurnCompleted(conversationId: string): void {
      if (closed) return
      if (activeConversationId !== conversationId) {
        clearTimer()
        activeConversationId = conversationId
        completedTurns = 0
      }
      completedTurns += 1
      enqueue(conversationId)
      // agy's background summarizer may overwrite annotations.title shortly
      // after the first turn completes; re-verify once after a brief delay.
      if (completedTurns <= 2) {
        clearTimer()
        recheckTimer = setTimeout(() => {
          recheckTimer = undefined
          enqueue(conversationId)
        }, recheckDelayMs)
        recheckTimer.unref?.()
      }
    },
    close(): void {
      closed = true
      clearTimer()
    },
  }
}
