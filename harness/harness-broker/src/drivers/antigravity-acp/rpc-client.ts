import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { asRecord, getNumber, getString } from '../hook-json'

export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }
}

type Frame = Record<string, unknown>
type Request = ReturnType<typeof Promise.withResolvers<Frame>>

export class AcpRpcClient {
  private nextId = 1
  private pending = new Map<number, { method: string; request: Request }>()
  private closed = false

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly observe: (method: string, line: string) => void,
    private readonly permissionNotice: () => void,
    private readonly onError: (error: Error) => void
  ) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
    lines.on('line', (line) => {
      if (this.closed || !line.trim()) return
      try {
        this.receive(line)
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.stdin.on('error', (error) => this.fail(error))
    child.on('error', (error) => this.fail(error))
  }

  request(method: string, params: Frame): { id: number; response: Promise<Frame> } {
    const id = this.nextId++
    const request = Promise.withResolvers<Frame>()
    this.pending.set(id, { method, request })
    try {
      this.write({ id, method, params })
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
    return { id, response: request.promise }
  }

  notify(method: string, params: Frame): void {
    this.write({ method, params })
  }

  close(error = new Error('ACP connection closed')): void {
    if (this.closed) return
    this.closed = true
    for (const { request } of this.pending.values()) request.reject(error)
    this.pending.clear()
    this.child.stdin.end()
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.close(error)
    this.onError(error)
  }

  private write(message: Frame): void {
    if (this.closed || !this.child.stdin.writable || this.child.stdin.destroyed) {
      throw new Error('ACP stdin is closed')
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  private receive(line: string): void {
    const frame = asRecord(JSON.parse(line))
    const method = getString(frame, 'method')
    if (method !== undefined) {
      this.observe(method, line)
      if ('id' in frame) this.answer(frame, method)
      return
    }
    const id = getNumber(frame, 'id')
    const pending = id === undefined ? undefined : this.pending.get(id)
    if (id === undefined || pending === undefined) return
    this.observe(pending.method, line)
    this.pending.delete(id)
    if (frame['error'] !== undefined) {
      const error = asRecord(frame['error'])
      pending.request.reject(
        new AcpRpcError(
          getNumber(error, 'code') ?? -32603,
          getString(error, 'message') ?? 'ACP error'
        )
      )
    } else {
      pending.request.resolve(asRecord(frame['result']))
    }
  }

  private answer(frame: Frame, method: string): void {
    if (method !== 'session/request_permission') {
      this.write({
        id: frame['id'],
        error: { code: -32601, message: `Unhandled method ${method}` },
      })
      return
    }
    const options = asRecord(frame['params'])['options']
    const rejected = Array.isArray(options)
      ? options.map(asRecord).find((option) => option['kind'] === 'reject_once')
      : undefined
    const optionId = rejected && getString(rejected, 'optionId')
    this.permissionNotice()
    this.write({
      id: frame['id'],
      result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
    })
  }
}
