/**
 * What aspd answers on its socket beyond the compile methods themselves: the
 * operation surface (per-op summaries and the discovery ops health, version
 * and surface), the frame limit, and the JSON-RPC error shape callers see.
 */
import { ASPC_COMPILE_METHODS, AspcInspectionAuthorityError } from 'spaces-aspc'
import { ASPC_PROTOCOL_VERSION } from 'spaces-aspc-protocol'
import { BrokerError } from 'spaces-harness-broker'
import type {
  AspReleaseIdentity,
  BrokerErrorCode,
  JsonRpcError,
} from 'spaces-harness-broker-protocol'
import type { ProtocolServer } from 'spaces-harness-broker/protocol-server'
import packageManifest from '../../package.json'
import { asRecord } from './json-record.js'

/** 16 MiB excludes the LF delimiter; checked before buffering or parsing. */
export const ASPD_MAX_FRAME_BYTES = 16 * 1024 * 1024

const ASPD_OP_SUMMARIES: Record<
  (typeof ASPC_COMPILE_METHODS)[keyof typeof ASPC_COMPILE_METHODS],
  string
> = {
  'aspc.hello': 'Negotiate the compile interface and report the serving release.',
  'aspc.catalogAgents': 'List agents visible in an evaluation context.',
  'aspc.inspectAgent': 'Inspect an agent with an explicit evaluation context.',
  'aspc.catalogAgentInspection': 'List agent inspection selections.',
  'aspc.inspectAgentSelection': 'Inspect a selected agent declaration.',
  'aspc.compileHarnessInvocation':
    'Compile and materialize a harness invocation without starting it.',
  'aspc.resolveRuntimeDeclaration': 'Resolve a runtime declaration from its context.',
  'aspc.inspectRuntimePlacement': 'Inspect declared runtime placement intent.',
  'aspc.observeRuntimeCapability': 'Observe a runtime harness capability.',
  'aspc.observeContinuationArtifact': 'Inspect a continuation artifact.',
  'aspc.prepareProcessInvocation': 'Prepare process launch inputs without starting a process.',
}

/** Discovery has no params. Existing compile params retain their wire contract. */
function requireEmptyDiscoveryParams(params: unknown): void {
  const record = asRecord(params)
  if (params === undefined || (record !== undefined && Object.keys(record).length === 0)) return
  const keys = record === undefined ? [] : Object.keys(record)
  throw new BrokerError(
    -32602 as BrokerErrorCode,
    keys.length > 0
      ? `Unknown params: ${keys.join(', ')}. Call with params: {}.`
      : 'Params must be an empty object. Call with params: {}.'
  )
}

export interface AspdSurface {
  /** Record a compile method as it is registered; refuses one with no summary. */
  addCompileOp(method: string): void
  /** Register health, version and surface on one connection's server. */
  registerDiscovery(server: ProtocolServer): void
}

/** One surface per daemon, shared by every connection; ops list in registration order. */
export function createAspdSurface(releaseIdentity: AspReleaseIdentity | undefined): AspdSurface {
  const ops = new Map<string, { op: string; summary: string; stream: boolean }>()
  const discovery = {
    health: {
      summary: 'Report process health without checking dependencies.',
      handle: () => ({ ok: true, degraded: [] }),
    },
    version: {
      summary: 'Report the build, interface version and capabilities.',
      handle: () => ({
        buildVersion: releaseIdentity?.releaseId ?? packageManifest.version,
        interfaceVersion: ASPC_PROTOCOL_VERSION,
        capabilities: {
          health: true,
          version: true,
          surface: true,
          ...Object.fromEntries(Object.values(ASPC_COMPILE_METHODS).map((op) => [op, true])),
        },
        ...(releaseIdentity === undefined ? {} : { release: releaseIdentity }),
      }),
    },
    surface: {
      summary: 'List the registered operations and their summaries.',
      handle: () => ({ schemaVersion: 'aspd-surface/v1', ops: [...ops.values()] }),
    },
  }
  return {
    addCompileOp(method) {
      const summary = ASPD_OP_SUMMARIES[method as keyof typeof ASPD_OP_SUMMARIES]
      if (summary === undefined) throw new Error(`Missing aspd surface summary for ${method}`)
      ops.set(method, { op: method, summary, stream: false })
    },
    registerDiscovery(server) {
      for (const [op, entry] of Object.entries(discovery)) {
        ops.set(op, { op, summary: entry.summary, stream: false })
        server.register(op, async ({ params }) => {
          requireEmptyDiscoveryParams(params)
          return entry.handle()
        })
      }
    },
  }
}

/** Inspection authority refusals answer as internal errors carrying their code and status. */
export function toAspdServiceError(error: unknown): unknown {
  return error instanceof AspcInspectionAuthorityError
    ? new BrokerError(-32603 as BrokerErrorCode, error.message, {
        code: error.code,
        status: error.status,
      })
    : error
}

/** Numeric JSON-RPC codes, messages and existing structured data remain intact. */
export function adviseAspdError(error: JsonRpcError, method: string): JsonRpcError {
  const data = asRecord(error.data) ?? {}
  const reason =
    typeof data['reason'] === 'string'
      ? data['reason']
      : error.code === -32601
        ? 'op_unknown'
        : error.code === -32602
          ? 'invalid_params'
          : error.code === -32700
            ? 'parse_error'
            : 'internal_error'
  const advice =
    reason === 'op_unknown'
      ? 'Call surface with params: {} to list valid operations.'
      : reason === 'frame_too_large'
        ? `Send one JSON-RPC request of at most ${ASPD_MAX_FRAME_BYTES} UTF-8 bytes followed by LF; call health with params: {} to check recovery.`
        : reason === 'empty_frame' || reason === 'parse_error'
          ? 'Send a JSON-RPC object followed by LF, for example {"jsonrpc":"2.0","id":1,"method":"health","params":{}}.'
          : reason === 'invalid_params'
            ? `Correct the named params issues and call ${method} again; call surface with params: {} to list operations.`
            : `Retry ${method} with the same params (compile service calls are idempotent); call health with params: {} if the failure persists.`
  return { ...error, data: { ...data, reason, advice } }
}
