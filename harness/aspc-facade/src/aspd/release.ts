/**
 * The immutable ASP release an aspd serves from (T-08539, docs/aspd.md): bind
 * it from its on-disk manifest, and report it on every compile the daemon
 * answers. Clients host workers from the release reported here.
 */
import { constants, accessSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { AspcService } from 'spaces-aspc'
import { createAspcService } from 'spaces-aspc'
import type {
  AspcCompileHarnessInvocationRequest,
  AspcCompileHarnessInvocationResponse,
  AspcExecutionRelease,
  AspcHelloRequest,
  AspcHelloResponse,
} from 'spaces-aspc-protocol'
import type { AspReleaseIdentity } from 'spaces-harness-broker-protocol'
import { createRuntimeCompiler, runtimeDependencies } from '../runtime-compiler.js'
import {
  LEGACY_RUST_CODEX_QUALIFICATION,
  RUST_CODEX_ALTERNATIVE,
  RUST_CODEX_DRIVER,
  presentsInvocation,
  usesRustCodex,
  workerPolicyNamespace,
} from '../worker-policy.js'
import { asRecord } from './json-record.js'

export const ASPD_WORKER_ARGV_PREFIX = ['run', '--transport', 'unix'] as const

interface AspdWorkerBinding {
  executable: string
  hostedDrivers: string[]
  headlessOnly?: boolean
}

/** The release a daemon serves from, verified against its on-disk manifest. */
export interface AspdReleaseBinding {
  identity: AspReleaseIdentity
  releaseRoot: string
  workers: Record<string, AspdWorkerBinding>
  rustCodexWorker?: AspdWorkerBinding | undefined
  claudeStatuslineSource: { path: string; sha256: string; required: true }
}

interface ReleaseManifest {
  releaseId?: unknown
  sourceCommit?: unknown
  executables?: Record<string, { launcher?: unknown } | undefined>
  workerBindings?: Record<string, unknown> | undefined
  workerAlternatives?: Record<string, { executable?: unknown; qualification?: unknown } | undefined>
  workerPresentation?: Record<string, unknown> | undefined
  assets?: Record<string, { path?: unknown; sha256?: unknown } | undefined> | undefined
}

/** A launcher path inside the release, resolved and proven executable. */
function releaseExecutable(releaseRoot: string, releaseId: string, launcher: string): string {
  const executable = realpathSync(join(releaseRoot, launcher))
  if (!executable.startsWith(`${releaseRoot}${sep}`)) {
    throw new Error(`worker executable escapes release ${releaseId}`)
  }
  accessSync(executable, constants.X_OK)
  return executable
}

function bindWorkers(
  manifest: ReleaseManifest,
  releaseRoot: string,
  releaseId: string
): AspdReleaseBinding['workers'] {
  const bindings = asRecord(manifest.workerBindings)
  if (bindings === undefined) throw new Error(`release ${releaseId} has no worker binding table`)
  const workers: AspdReleaseBinding['workers'] = {}
  const hostedByExecutable = new Map<string, string[]>()
  for (const [driver, executableName] of Object.entries(bindings)) {
    if (typeof executableName !== 'string') {
      throw new Error(`release ${releaseId} has invalid worker binding for ${driver}`)
    }
    const launcher = manifest.executables?.[executableName]?.launcher
    if (typeof launcher !== 'string') {
      throw new Error(`release ${releaseId} binding ${driver} has no worker executable`)
    }
    const executable = releaseExecutable(releaseRoot, releaseId, launcher)
    const hostedDrivers = hostedByExecutable.get(executable) ?? []
    hostedDrivers.push(driver)
    hostedByExecutable.set(executable, hostedDrivers)
    workers[driver] = { executable, hostedDrivers }
  }
  if (manifest.workerPresentation !== undefined) {
    const presentation = asRecord(manifest.workerPresentation)
    if (presentation === undefined) {
      throw new Error(`release ${releaseId} has invalid worker presentation restrictions`)
    }
    for (const [driver, restriction] of Object.entries(presentation)) {
      const worker = workers[driver]
      if (restriction !== 'headless-only' || worker === undefined) {
        throw new Error(`release ${releaseId} has invalid worker presentation for ${driver}`)
      }
      worker.headlessOnly = true
    }
  }
  for (const hostedDrivers of hostedByExecutable.values()) hostedDrivers.sort()
  return workers
}

/** The qualified Rust Codex alternative, or undefined: an eligible request then refuses. */
function bindRustCodexWorker(
  manifest: ReleaseManifest,
  releaseRoot: string,
  releaseId: string
): AspdReleaseBinding['rustCodexWorker'] {
  const alternative = manifest.workerAlternatives?.[RUST_CODEX_DRIVER]
  if (
    alternative?.executable !== RUST_CODEX_ALTERNATIVE.executable ||
    (alternative.qualification !== RUST_CODEX_ALTERNATIVE.qualification &&
      alternative.qualification !== LEGACY_RUST_CODEX_QUALIFICATION)
  ) {
    return undefined
  }
  const launcher = manifest.executables?.[alternative.executable]?.launcher
  if (typeof launcher !== 'string') return undefined
  try {
    return {
      executable: releaseExecutable(releaseRoot, releaseId, launcher),
      hostedDrivers: [RUST_CODEX_DRIVER],
      headlessOnly: alternative.qualification === LEGACY_RUST_CODEX_QUALIFICATION,
    }
  } catch {
    return undefined
  }
}

function bindClaudeStatusline(
  manifest: ReleaseManifest,
  releaseRoot: string,
  releaseId: string
): AspdReleaseBinding['claudeStatuslineSource'] {
  const statusline = manifest.assets?.['claude-statusline']
  if (typeof statusline?.path !== 'string' || typeof statusline.sha256 !== 'string') {
    throw new Error(`release ${releaseId} has no Claude statusline asset`)
  }
  const path = resolve(releaseRoot, statusline.path)
  if (!path.startsWith(`${releaseRoot}${sep}`)) {
    throw new Error(`Claude statusline asset escapes release ${releaseId}`)
  }
  return { path, sha256: statusline.sha256, required: true }
}

/**
 * Resolve the release containing `executablePath` (`<root>/libexec/aspd`) and
 * prove its manifest names the compiled-in identity. Refuses rather than
 * guessing: an aspd that cannot name its own release has nothing to bind.
 */
export function resolveAspdReleaseBinding(
  identity: AspReleaseIdentity | undefined,
  executablePath: string,
  explicitReleaseRoot?: string
): AspdReleaseBinding {
  if (identity === undefined) {
    throw new Error('aspd must run from an immutable ASP release: no compiled-in release identity')
  }
  const { releaseId } = identity
  const payload = realpathSync(executablePath)
  const releaseRoot =
    explicitReleaseRoot === undefined
      ? dirname(dirname(payload))
      : realpathSync(explicitReleaseRoot)
  if (
    (explicitReleaseRoot === undefined && basename(dirname(payload)) !== 'libexec') ||
    basename(releaseRoot) !== releaseId
  ) {
    throw new Error(`aspd payload is not inside release ${releaseId}: ${payload}`)
  }
  const manifest = JSON.parse(
    readFileSync(join(releaseRoot, 'release.json'), 'utf8')
  ) as ReleaseManifest
  if (manifest.releaseId !== releaseId || manifest.sourceCommit !== identity.sourceCommit) {
    throw new Error(`release manifest does not match compiled-in identity ${releaseId}`)
  }
  const workers = bindWorkers(manifest, releaseRoot, releaseId)
  const rustCodexWorker = bindRustCodexWorker(manifest, releaseRoot, releaseId)
  return {
    identity: { ...identity },
    releaseRoot,
    workers,
    rustCodexWorker,
    claudeStatuslineSource: bindClaudeStatusline(manifest, releaseRoot, releaseId),
  }
}

/**
 * Report the unix transport and the serving release, and attach the release
 * binding to successful harness-invocation compiles. Everything the underlying
 * service returns is passed through unchanged.
 */
export function createReleaseBoundAspcService(
  service: AspcService,
  binding: AspdReleaseBinding
): AspcService {
  const namespace = workerPolicyNamespace(binding.releaseRoot)
  return {
    ...service,
    async hello(req: AspcHelloRequest): Promise<AspcHelloResponse> {
      const response = await service.hello(req)
      return {
        ...response,
        capabilities: {
          ...response.capabilities,
          cohostedBroker: false,
          transports: ['unix-jsonrpc-ndjson'],
        },
        release: { ...binding.identity },
      }
    },
    async compileHarnessInvocation(
      req: AspcCompileHarnessInvocationRequest
    ): Promise<AspcCompileHarnessInvocationResponse> {
      const response = await service.compileHarnessInvocation(req)
      if (!response.ok) return response
      const brokerDriver = response.plan.execution.driver
      const defaultWorker = binding.workers[brokerDriver]
      const rust = usesRustCodex(namespace, req.compileRequest, response.plan)
      if (rust === 'subject-mismatch') {
        return {
          schemaVersion: response.schemaVersion,
          ok: false,
          diagnostics: [
            ...response.diagnostics,
            {
              level: 'error',
              code: 'configured_context_mismatch',
              message: 'Canonical scope and configured compile subject disagree',
              plane: 'asp-compiler',
            },
          ],
        }
      }
      const worker = rust ? binding.rustCodexWorker : defaultWorker
      if (worker === undefined || (worker.headlessOnly && presentsInvocation(response.plan))) {
        const diagnostic = {
          level: 'error' as const,
          code: 'release_worker_driver_unavailable',
          message: 'Selected broker driver is not hosted by this ASP release',
          plane: 'asp-compiler' as const,
          details: { releaseId: binding.identity.releaseId, brokerDriver },
        }
        const diagnostics = [...response.diagnostics, diagnostic]
        return {
          schemaVersion: response.schemaVersion,
          ok: false,
          diagnostics,
        }
      }
      const executionRelease: AspcExecutionRelease = {
        ...binding.identity,
        releaseRoot: binding.releaseRoot,
        worker: {
          protocol: response.plan.execution.protocol,
          executable: worker.executable,
          hostedDrivers: [...worker.hostedDrivers],
          argvPrefix: [...ASPD_WORKER_ARGV_PREFIX],
        },
      }
      return { ...response, executionRelease }
    },
    async prepareProcessInvocation(req) {
      const response = await service.prepareProcessInvocation(req)
      if (response['ok'] !== true) return response
      return {
        ...response,
        release: { ...binding.identity, releaseRoot: binding.releaseRoot },
      }
    },
  }
}

/** Compose the standalone daemon's compiler and execution dependencies once. */
export function createAspdService(binding: AspdReleaseBinding): AspcService {
  return createReleaseBoundAspcService(
    createAspcService({
      compiler: createRuntimeCompiler({ claudeStatuslineSource: binding.claudeStatuslineSource }),
      runtimeDependencies,
    }),
    binding
  )
}

/**
 * The Praesidium var root of a namespaced release (`<var>/aspd/releases/<id>`):
 * the namespace's parent, as `just install` lays it out (repo/../var/aspd).
 * Undefined for a release outside a namespace; the writer then falls back to
 * its default.
 */
export function aspdVarRoot(releaseRoot: string): string | undefined {
  const releases = dirname(releaseRoot)
  return basename(releases) === 'releases' ? dirname(dirname(releases)) : undefined
}
