import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseScopeRef, validateToken } from 'agent-scope'
import type {
  AspcCompileHarnessInvocationRequest,
  AspcCompileHarnessInvocationResponse,
} from 'spaces-aspc-protocol'

export const WORKER_POLICY_FILE = 'worker-policy.json'
const SCOPED_POLICY = 'aspd-worker-policy/v1'
const COHORT_POLICY = 'aspd-worker-policy/v2'
export const RUST_CODEX_DRIVER = 'codex-app-server'
export const RUST_CLAUDE_DRIVER = 'claude-code-hrcpty'
export const RUST_CLAUDE_TMUX_DRIVER = 'claude-code-tmux'
export const RUST_CODEX_ALTERNATIVE = {
  executable: 'harness-broker-experimental',
  qualification: 'headless-and-presented-codex/v1',
} as const

export const LEGACY_RUST_CODEX_QUALIFICATION = 'fresh-headless-codex-text/v1'

export const RUST_WORKER_ALTERNATIVES = {
  [RUST_CODEX_DRIVER]: RUST_CODEX_ALTERNATIVE,
  [RUST_CLAUDE_DRIVER]: {
    executable: RUST_CODEX_ALTERNATIVE.executable,
    qualification: 'claude-hrcpty-supervisor/v1',
  },
  [RUST_CLAUDE_TMUX_DRIVER]: {
    executable: RUST_CODEX_ALTERNATIVE.executable,
    qualification: 'claude-tmux-hrc-pane/v1',
  },
} as const

export type RustWorkerDriver = keyof typeof RUST_WORKER_ALTERNATIVES

export function isRustWorkerDriver(driver: unknown): driver is RustWorkerDriver {
  return typeof driver === 'string' && Object.hasOwn(RUST_WORKER_ALTERNATIVES, driver)
}

export function matchesRustWorkerAlternative(
  driver: RustWorkerDriver,
  executable: unknown,
  qualification: unknown
): boolean {
  const expected = RUST_WORKER_ALTERNATIVES[driver]
  return (
    executable === expected.executable &&
    (qualification === expected.qualification ||
      (driver === RUST_CODEX_DRIVER && qualification === LEGACY_RUST_CODEX_QUALIFICATION))
  )
}

type WorkerPolicy =
  | { schemaVersion: typeof SCOPED_POLICY; overrides: { agent: string; project: string }[] }
  | {
      schemaVersion: typeof COHORT_POLICY
      overrides: { agent: string; scope: 'all-projects'; driver: RustWorkerDriver }[]
    }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseWorkerPolicy(contents: string): WorkerPolicy {
  const value: unknown = JSON.parse(contents)
  if (
    !record(value) ||
    Object.keys(value).length !== 2 ||
    (value['schemaVersion'] !== SCOPED_POLICY && value['schemaVersion'] !== COHORT_POLICY) ||
    !Array.isArray(value['overrides'])
  ) {
    throw new Error('invalid ASP worker policy')
  }
  const seen = new Set<string>()
  if (value['schemaVersion'] === COHORT_POLICY) {
    const overrides = value['overrides'].map((entry: unknown) => {
      if (
        !record(entry) ||
        Object.keys(entry).length !== 3 ||
        typeof entry['agent'] !== 'string' ||
        validateToken(entry['agent'], 'agent') !== undefined ||
        entry['scope'] !== 'all-projects' ||
        !isRustWorkerDriver(entry['driver']) ||
        (entry['driver'] !== RUST_CODEX_DRIVER && entry['agent'] !== 'rector')
      ) {
        throw new Error('invalid ASP worker policy override')
      }
      const agent = entry['agent']
      const driver = entry['driver']
      const key = `${agent}:${driver}`
      if (seen.has(key)) throw new Error(`duplicate ASP worker policy override: ${key}`)
      seen.add(key)
      return { agent, scope: entry['scope'], driver } as const
    })
    return { schemaVersion: COHORT_POLICY, overrides }
  }
  const overrides = value['overrides'].map((entry: unknown) => {
    if (
      !record(entry) ||
      Object.keys(entry).length !== 2 ||
      typeof entry['agent'] !== 'string' ||
      typeof entry['project'] !== 'string' ||
      validateToken(entry['agent'], 'agent') !== undefined ||
      validateToken(entry['project'], 'project') !== undefined
    ) {
      throw new Error('invalid ASP worker policy override')
    }
    const key = `${entry['agent']}:${entry['project']}`
    if (seen.has(key)) throw new Error(`duplicate ASP worker policy override: ${key}`)
    seen.add(key)
    return { agent: entry['agent'], project: entry['project'] }
  })
  return { schemaVersion: SCOPED_POLICY, overrides }
}

export function readWorkerPolicy(namespace: string): WorkerPolicy {
  try {
    return parseWorkerPolicy(readFileSync(join(namespace, WORKER_POLICY_FILE), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { schemaVersion: SCOPED_POLICY, overrides: [] }
  }
}

export function workerPolicyNamespace(releaseRoot: string): string | undefined {
  const releases = dirname(releaseRoot)
  return basename(releases) === 'releases' ? dirname(releases) : undefined
}

function scopeSubject(req: AspcCompileHarnessInvocationRequest['compileRequest']) {
  const scopeRef = req.correlation.scopeRef
  const scope = canonicalScope(scopeRef)
  if (scope === undefined) return undefined
  const correlation = req.placement['correlation']
  const session = record(correlation) ? correlation['sessionRef'] : undefined
  const placementScope = record(session) ? session['scopeRef'] : undefined
  const placed = placementScope === undefined ? scope : canonicalScope(placementScope)
  const bundle = req.placement['bundle']
  const agentAgrees =
    scope.agentId === req.agent.id &&
    scope.agentId === placed?.agentId &&
    (!record(bundle) || bundle['kind'] !== 'agent-project' || bundle['agentName'] === scope.agentId)
  return {
    agent: scope.agentId,
    placedAgent: placed?.agentId,
    project: scope.projectId,
    scopedMatch: agentAgrees && scope.projectId === placed?.projectId,
    cohortMatch: agentAgrees && (placementScope === undefined || placementScope === scopeRef),
  }
}

function canonicalScope(scope: unknown): ReturnType<typeof parseScopeRef> | undefined {
  if (typeof scope !== 'string') return undefined
  try {
    return parseScopeRef(scope)
  } catch {
    return undefined
  }
}

function exactRecord(value: unknown, field: string, expected: unknown): boolean {
  return record(value) && Object.keys(value).length === 1 && value[field] === expected
}

function qualifiedEnvironment(locked: Record<string, string>, dispatch: Record<string, string>) {
  const ambient = new Set([
    'HOME',
    'PATH',
    'SHELL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'USER',
    'USERNAME',
    'TERM',
    'LANG',
    'TZ',
  ])
  const reserved =
    /^(LC_|NODE_|npm_|NPM_|XDG_)|^(OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|SSH_AUTH_SOCK|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)$|_(TOKEN|PASSWORD)$/
  // HRC removes locked keys from the dispatch channel when freezing the start.
  const runtimeEnv = Object.entries(dispatch).filter(([key]) => !Object.hasOwn(locked, key))
  return [...Object.entries(locked), ...runtimeEnv].every(
    ([key, value]) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
      !ambient.has(key) &&
      !reserved.test(key) &&
      typeof value === 'string' &&
      !value.includes('\0')
  )
}

export function presentsInvocation(
  plan: Extract<AspcCompileHarnessInvocationResponse, { ok: true }>['plan']
): boolean {
  const { execution } = plan
  const spec = execution.dispatchRequest.startRequest.spec
  return (
    plan.selection.presentation ||
    execution.hosting.terminalRequired ||
    execution.presentationSurface !== undefined ||
    spec.interaction?.mode !== 'headless' ||
    ('presentation' in spec.driver &&
      spec.driver.presentation !== undefined &&
      spec.driver.presentation !== 'none') ||
    ('transport' in spec.driver && spec.driver.transport === 'websocket-unix')
  )
}

type CompilePlan = Extract<AspcCompileHarnessInvocationResponse, { ok: true }>['plan']

/** HRC allocates the terminal lease required by the selected hosting recipe. */
function qualifiedClaude(plan: CompilePlan, kind: RustWorkerDriver): boolean {
  const { dispatchRequest, hosting, protocol } = plan.execution
  const { driver, harness, process, interaction } = dispatchRequest.startRequest.spec
  const hrcpty = kind === RUST_CLAUDE_DRIVER
  const host = hrcpty ? 'hrcpty' : 'tmux'
  return (
    protocol === 'harness-broker/0.2' &&
    hosting.executionTransport === 'pty' &&
    hosting.terminalRequired &&
    hosting.terminalHost === host &&
    hosting.processExecution === (hrcpty ? 'supervisor-process' : 'broker-process') &&
    driver.kind === kind &&
    'terminalHost' in driver &&
    driver['terminalHost'] === host &&
    harness.frontend === 'claude-code' &&
    harness.provider === 'anthropic' &&
    harness.driver === kind &&
    process?.harnessTransport?.kind === 'pty' &&
    process.execution === undefined &&
    interaction?.mode === 'interactive'
  )
}

export function usesRustWorker(
  namespace: string | undefined,
  req: AspcCompileHarnessInvocationRequest['compileRequest'],
  plan: CompilePlan
): boolean | 'subject-mismatch' {
  const { driver } = plan.execution
  if (namespace === undefined || !isRustWorkerDriver(driver)) return false
  const subject = scopeSubject(req)
  if (subject === undefined) return false
  const codex = driver === RUST_CODEX_DRIVER
  if (!(codex ? qualifiedCodex(req, plan) : qualifiedClaude(plan, driver))) return false
  const policy = readWorkerPolicy(namespace)
  if (policy.schemaVersion === COHORT_POLICY) {
    const optedIn = policy.overrides.some(
      (entry) =>
        entry.driver === driver &&
        (entry.agent === subject.agent ||
          entry.agent === req.agent.id ||
          entry.agent === subject.placedAgent)
    )
    return optedIn && (subject.cohortMatch || 'subject-mismatch')
  }
  return (
    codex &&
    subject.scopedMatch &&
    policy.overrides.some(
      ({ agent, project }) => agent === subject.agent && project === subject.project
    )
  )
}

/** Mirror the qualified unix worker's Dispatch::parse for compiler-produced Codex plans. */
function qualifiedCodex(
  req: AspcCompileHarnessInvocationRequest['compileRequest'],
  plan: CompilePlan
): boolean {
  const { execution } = plan
  const { startRequest, runtime, lifecyclePolicy, dispatchEnv } = execution.dispatchRequest
  const { spec, initialInput } = startRequest
  const { driver, interaction, process } = spec
  if (driver.kind !== RUST_CODEX_DRIVER) return false
  const presented = presentsInvocation(plan)
  const { terminalHost, terminalRequired, processExecution } = execution.hosting
  const qualifiedHost = presented
    ? terminalRequired &&
      execution.presentationSurface?.terminalHost === terminalHost &&
      execution.presentationSurface?.transport === 'websocket-unix' &&
      ((terminalHost === 'tmux' && processExecution === 'broker-process') ||
        (terminalHost === 'hrcpty' && processExecution === 'supervisor-process')) &&
      driver.presentation === 'codex-tui' &&
      driver.transport === 'websocket-unix'
    : terminalHost === undefined &&
      processExecution === 'broker-process' &&
      (driver.transport === undefined || driver.transport === 'jsonrpc-stdio')
  if (
    !qualifiedHost ||
    execution.protocol !== 'harness-broker/0.2' ||
    execution.hosting.executionTransport !== 'jsonrpc-stdio' ||
    spec.launch !== undefined ||
    'agent' in spec ||
    'sdk' in spec ||
    interaction?.mode !== (presented ? 'interactive' : 'headless') ||
    interaction.turnConcurrency !== 'single' ||
    (interaction.inputQueue !== 'none' && interaction.inputQueue !== 'fifo') ||
    process === undefined ||
    process.execution !== undefined ||
    process.harnessTransport?.kind !== 'jsonrpc-stdio' ||
    process.command.length === 0 ||
    process.command.includes('\0') ||
    process.cwd.length === 0 ||
    process.cwd.includes('\0') ||
    (driver.approvalPolicy !== undefined && driver.approvalPolicy !== 'never') ||
    !exactRecord(driver.permissionPolicy, 'mode', 'deny') ||
    (req.hrcPolicy.permissionPolicy !== undefined && req.hrcPolicy.permissionPolicy.mode !== 'deny')
  ) {
    return false
  }
  if (initialInput !== undefined) {
    // ASP has already validated the input and response format. The worker's
    // Codex subset adds the user-only and nonempty effective input checks.
    const { kind, content } = initialInput
    if (
      (kind !== undefined && kind !== 'user') ||
      (presented && initialInput.responseFormat?.kind === 'json_schema') ||
      !content.every((part) => part.type === 'text' || part.type === 'local_image') ||
      !(
        (Array.isArray(driver.defaultImageAttachments) &&
          driver.defaultImageAttachments.length > 0) ||
        content.some((part) => part.type === 'local_image') ||
        content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n').length > 0
      )
    ) {
      return false
    }
  }
  if (
    runtime !== undefined &&
    Object.keys(runtime).length !== 0 &&
    !exactRecord(runtime, 'terminalSurfaceRequired', presented)
  ) {
    return false
  }
  // Standard HRC adds its durable keep-alive policy after compile when omitted.
  if (
    lifecyclePolicy !== undefined &&
    (lifecyclePolicy.schemaVersion !== 'harness-broker.lifecycle-policy/v1' ||
      typeof lifecyclePolicy.policyId !== 'string' ||
      typeof lifecyclePolicy.policyHash !== 'string' ||
      !exactRecord(lifecyclePolicy.retention, 'mode', 'keep-alive') ||
      !exactRecord(lifecyclePolicy.harnessRecovery, 'mode', 'none') ||
      !exactRecord(lifecyclePolicy.turnRetry, 'mode', 'none'))
  ) {
    return false
  }
  const paths = process.pathPrepend ?? []
  if (
    new Set(paths).size !== paths.length ||
    paths.some((path) => !path.startsWith('/') || /[:\0]/.test(path))
  ) {
    return false
  }
  if (
    Object.entries(process.limits ?? {}).some(
      ([key, value]) =>
        !['startupTimeoutMs', 'turnTimeoutMs', 'stopGraceMs'].includes(key) ||
        !Number.isInteger(value) ||
        value <= 0 ||
        value > 0xffffffff
    )
  ) {
    return false
  }
  return qualifiedEnvironment(process.lockedEnv ?? {}, dispatchEnv ?? {})
}
