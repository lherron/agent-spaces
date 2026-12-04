/**
 * Worker-binding qualification for an inspected release: every bound driver
 * must be advertised by an identity-bound executable, and a Rust worker must
 * advertise the unix control and retention capabilities HRC relies on.
 */
import {
  RUST_CODEX_ALTERNATIVE,
  RUST_CODEX_DRIVER,
  isRustWorkerDriver,
  matchesRustWorkerAlternative,
} from '../../harness/aspc-facade/src/worker-policy.ts'
import { fail } from './fail.ts'
import {
  type AspReleaseManifest,
  type AssetResolution,
  type ExecutableName,
  type ExecutableResolution,
  IDENTITY_BOUND_EXECUTABLES,
  RUST_CLAUDE_DRIVERS,
  isExecutableName,
} from './manifest.ts'

type RustDriverCapabilities = {
  input?: { user?: unknown; steer?: unknown }
  control?: { stop?: unknown; snapshot?: unknown; dispose?: unknown; attach?: unknown }
  bracketMintingMode?: unknown
  continuation?: { provider?: unknown; keyKind?: unknown }
  lifecycle?: {
    runtimeRetention?: unknown
    harnessRecovery?: unknown
    turnRetry?: unknown
  }
  turns?: { concurrency?: unknown }
}

function assertQualifiedRustDriver(
  kind: string,
  capabilities: RustDriverCapabilities | undefined
): void {
  if (
    capabilities?.input?.user !== true ||
    (kind === RUST_CODEX_DRIVER &&
      (capabilities.input.steer !== true || capabilities.control?.snapshot !== true)) ||
    (RUST_CLAUDE_DRIVERS.has(kind) &&
      (capabilities.bracketMintingMode !== 'harness-evidence' ||
        capabilities.continuation?.provider !== 'anthropic' ||
        capabilities.continuation.keyKind !== 'session' ||
        capabilities.control?.attach !== true)) ||
    capabilities.control?.stop !== true ||
    capabilities.control.dispose !== true ||
    JSON.stringify(capabilities.lifecycle?.runtimeRetention) !== '["keep-alive"]' ||
    JSON.stringify(capabilities.lifecycle?.harnessRecovery) !== '["none"]' ||
    JSON.stringify(capabilities.lifecycle?.turnRetry) !== '["none"]' ||
    capabilities.turns?.concurrency !== 'single'
  ) {
    fail(`Rust worker lacks qualified unix control and retention capabilities: ${kind}`)
  }
}

/** The executable's `drivers --json` inventory, as driver kind to availability. */
function readDriverInventory(
  launcher: string,
  executableName: ExecutableName,
  cwd: string
): Map<string, boolean> {
  const result = Bun.spawnSync({
    cmd: [launcher, 'drivers', '--json'],
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    fail(`worker ${executableName} driver inventory failed: ${result.stderr.toString().trim()}`)
  }
  let drivers: unknown
  try {
    drivers = JSON.parse(result.stdout.toString())
  } catch {
    fail(`worker ${executableName} driver inventory returned invalid JSON`)
  }
  if (!Array.isArray(drivers)) fail(`worker ${executableName} driver inventory is not an array`)
  const inventory = new Map<string, boolean>()
  for (const entry of drivers) {
    if (typeof entry !== 'object' || entry === null) continue
    const summary = entry as Record<string, unknown>
    const kind = summary['kind']
    const available = summary['available']
    if (typeof kind !== 'string' || typeof available !== 'boolean') continue
    if (inventory.has(kind)) fail(`worker ${executableName} advertises duplicate driver: ${kind}`)
    if (executableName === RUST_CODEX_ALTERNATIVE.executable) {
      assertQualifiedRustDriver(kind, summary['capabilities'] as RustDriverCapabilities | undefined)
    }
    inventory.set(kind, available)
  }
  return inventory
}

/** Assets a binding-aware release must carry for the workers it binds. */
export function assertWorkerAssets(
  manifest: AspReleaseManifest,
  assetResolution: AssetResolution
): void {
  const workerBindings = manifest.workerBindings
  if (workerBindings !== undefined && assetResolution['claude-statusline'] === undefined) {
    fail('binding-aware release is missing required asset: claude-statusline')
  }
  if (
    (workerBindings?.['agent-harness'] === 'agent-harness' ||
      workerBindings?.['agent-harness-tmux'] === 'agent-harness') &&
    assetResolution['photon-wasm'] === undefined
  ) {
    fail('agent-harness release worker is missing required asset: photon-wasm')
  }
}

/** Presentation restrictions and Rust alternatives, as extra bindings to qualify. */
function alternativeBindings(manifest: AspReleaseManifest): [string, string][] {
  const workerBindings = manifest.workerBindings
  if (manifest.workerPresentation !== undefined) {
    const presentation = manifest.workerPresentation
    if (
      typeof presentation !== 'object' ||
      presentation === null ||
      Array.isArray(presentation) ||
      Object.entries(presentation).some(
        ([driver, restriction]) => restriction !== 'headless-only' || !workerBindings?.[driver]
      )
    ) {
      fail('invalid worker presentation restrictions')
    }
  }
  if (
    workerBindings?.['codex-app-server'] === 'harness-broker-experimental' &&
    manifest.workerPresentation?.['codex-app-server'] !== 'headless-only'
  ) {
    fail('Rust Codex worker requires a headless-only binding')
  }
  const alternatives = manifest.workerAlternatives
  if (
    alternatives !== undefined &&
    (typeof alternatives !== 'object' || alternatives === null || Array.isArray(alternatives))
  ) {
    fail('invalid Rust worker alternatives')
  }
  const bindings: [string, string][] = []
  for (const [driver, alternative] of Object.entries(alternatives ?? {})) {
    if (
      !isRustWorkerDriver(driver) ||
      !matchesRustWorkerAlternative(driver, alternative?.executable, alternative?.qualification) ||
      Object.keys(alternative).length !== 2 ||
      workerBindings?.[driver] !== 'harness-broker' ||
      manifest.workerPresentation?.[driver] !== undefined
    ) {
      fail(`invalid Rust worker alternative: ${driver}`)
    }
    bindings.push([driver, alternative.executable])
  }
  return bindings
}

export function inspectWorkerBindings(
  manifest: AspReleaseManifest,
  resolution: ExecutableResolution,
  releasePath: string
): void {
  const alternatives = alternativeBindings(manifest)
  const workerBindings = manifest.workerBindings
  if (workerBindings === undefined) return
  if (
    typeof workerBindings !== 'object' ||
    workerBindings === null ||
    Array.isArray(workerBindings)
  ) {
    fail('invalid worker binding table')
  }
  const inventories = new Map<ExecutableName, Map<string, boolean>>()
  for (const [driver, executableName] of [...Object.entries(workerBindings), ...alternatives]) {
    if (
      driver.length === 0 ||
      typeof executableName !== 'string' ||
      !isExecutableName(executableName)
    ) {
      fail(`invalid worker binding: ${driver}`)
    }
    const name = executableName as ExecutableName
    const executable = manifest.executables[name]
    if (executable === undefined) fail(`worker binding ${driver} names missing executable: ${name}`)
    if (executable.embeddedIdentity !== true || !IDENTITY_BOUND_EXECUTABLES.has(name)) {
      fail(`worker binding ${driver} names non-identity-bound executable: ${name}`)
    }
    const launcher = resolution[name]?.launcher
    if (launcher === undefined)
      fail(`worker binding ${driver} has no inspected executable: ${name}`)
    const inventory = inventories.get(name) ?? readDriverInventory(launcher, name, releasePath)
    inventories.set(name, inventory)
    if (!inventory.has(driver)) fail(`worker ${name} does not advertise bound driver: ${driver}`)
    if (
      name === 'harness-broker-experimental' &&
      (!(driver === RUST_CODEX_DRIVER || RUST_CLAUDE_DRIVERS.has(driver)) ||
        inventory.get(driver) !== true)
    ) {
      fail(`Rust worker binding requires a qualified, available driver: ${driver}`)
    }
  }
}
