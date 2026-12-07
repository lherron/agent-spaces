/**
 * Dependency closure computation via DFS postorder.
 *
 * WHY: Spaces can depend on other spaces. We need to compute
 * the full transitive closure and determine load order such
 * that dependencies are loaded before dependents.
 */

import { DisallowedDependencyEdgeError } from '../core/errors.js'
import type {
  CommitSha,
  LockFile,
  LockSpaceEntry,
  SpaceId,
  SpaceKey,
  SpaceManifest,
  SpaceRef,
  SpaceRefString,
} from '../core/index.js'
import {
  AGENT_COMMIT_MARKER,
  CyclicDependencyError,
  MissingDependencyError,
  PROJECT_COMMIT_MARKER,
  asSpaceKey,
  parseSpaceRef,
} from '../core/index.js'
import { type ImmutableSourceRoot, resolveImmutableSourceRoot } from './immutable-root.js'
import {
  type ManifestReadOptions,
  getSpaceDependencies,
  readSpaceManifest,
  readSpaceManifestFromFilesystem,
} from './manifest.js'
import { buildSpaceKey } from './ref-parser.js'
import { type ResolvedSelector, type SelectorResolveOptions, resolveSelector } from './selector.js'

/** Marker commit for @dev refs (not a real git SHA) */
export const DEV_COMMIT_MARKER = 'dev' as CommitSha

/**
 * A resolved space in the dependency graph.
 */
export interface ResolvedSpace {
  /** Unique key: <id>@<commit-prefix> */
  key: SpaceKey
  /** Space identifier */
  id: SpaceId
  /** Resolved commit SHA */
  commit: CommitSha
  /** Path in registry (or project for project spaces) */
  path: string
  /** The space manifest */
  manifest: SpaceManifest
  /** Resolution provenance */
  resolvedFrom: ResolvedSelector
  /** Direct dependency keys */
  deps: SpaceKey[]
  /** True if this is a project-local space */
  projectSpace?: boolean | undefined
  /** True if this is an agent-local space */
  agentSpace?: boolean | undefined
  lockedEntry?: LockSpaceEntry | undefined
}

/**
 * Result of closure computation.
 */
export interface ClosureResult {
  /** All resolved spaces keyed by SpaceKey */
  spaces: Map<SpaceKey, ResolvedSpace>
  /** Load order (dependencies first) */
  loadOrder: SpaceKey[]
  /** Root space keys (from compose) */
  roots: SpaceKey[]
}

/**
 * Options for closure computation.
 */
export interface ClosureOptions extends SelectorResolveOptions, ManifestReadOptions {
  /** Node-local mirror used only for immutable registry entries. */
  immutableCwd?: ImmutableSourceRoot | undefined
  lockReuse?: LockReuseContext | undefined
  oldRoots?: { refs: SpaceRefString[]; keys: SpaceKey[] } | undefined
  /**
   * Pinned spaces to use instead of resolving.
   * Map from SpaceId to CommitSha. When a space is in this map,
   * use the pinned commit instead of resolving the selector.
   * Used for selective upgrades (upgrading specific spaces while
   * keeping others at their locked versions).
   */
  pinnedSpaces?: Map<SpaceId, CommitSha> | undefined
  /**
   * Project root directory (contains project-agents.toml).
   * Required for resolving project-local spaces (space:project:<id>).
   */
  projectRoot?: string | undefined
  /**
   * Agent root directory (contains agent-profile.toml, spaces/).
   * Required for resolving agent-local spaces (space:agent:<id>).
   */
  agentRoot?: string | undefined
}

/** Shared graph state for one install across all targets. */
export interface LockReuseContext {
  lock: LockFile | null
  selected: Set<string> | null
  canonical: Map<SpaceKey, ResolvedSpace>
  reused: number
}

function identity(ref: SpaceRef): string {
  return JSON.stringify([
    ref.id,
    ref.path ?? null,
    !!ref.agentSpace,
    !!ref.projectSpace,
    ref.selector,
  ])
}

function findOldKey(ref: SpaceRef, refs: SpaceRefString[], keys: SpaceKey[]): SpaceKey | undefined {
  if (refs.length !== keys.length)
    throw new Error('Inconsistent lock: reference and key counts differ; run a full update')
  const matches = refs.flatMap((old, i) =>
    identity(parseSpaceRef(old)) === identity(ref) && keys[i] !== undefined ? [keys[i]] : []
  )
  if (new Set(matches).size > 1) throw new Error(`Ambiguous lock for ${ref.id}; run a full update`)
  return matches[0]
}

function validateOldReference(
  ref: SpaceRef,
  oldKey: SpaceKey | undefined,
  context: LockReuseContext | undefined
): LockSpaceEntry | undefined {
  const entry = oldKey && context?.lock?.spaces[oldKey]
  if (oldKey && !entry) throw new Error(`Inconsistent lock: missing ${oldKey}; run a full update`)
  if (entry && (entry.id !== ref.id || entry.path !== (ref.path ?? `spaces/${ref.id}`))) {
    throw new Error(`Inconsistent lock reference ${oldKey}; run a full update`)
  }
  if (entry) {
    const marker = ref.agentSpace
      ? AGENT_COMMIT_MARKER
      : ref.projectSpace
        ? PROJECT_COMMIT_MARKER
        : ref.selector.kind === 'dev'
          ? DEV_COMMIT_MARKER
          : undefined
    const wrongSource =
      !!entry.agentSpace !== !!ref.agentSpace || !!entry.projectSpace !== !!ref.projectSpace
    const wrongCommit = marker ? entry.commit !== marker : !/^[0-9a-f]{7,64}$/.test(entry.commit)
    const wrongIntegrity = (entry.integrity === 'sha256:dev') !== (marker === DEV_COMMIT_MARKER)
    if (wrongSource || wrongCommit || wrongIntegrity)
      throw new Error(`Inconsistent lock source for ${oldKey}; run a full update`)
  }
  return entry
}

function validateCanonicalSource(ref: SpaceRef, node: ResolvedSpace): void {
  if (
    node.path !== (ref.path ?? `spaces/${ref.id}`) ||
    !!node.agentSpace !== !!ref.agentSpace ||
    !!node.projectSpace !== !!ref.projectSpace
  ) {
    throw new Error(`Conflicting sources for ${node.key}; run a full update`)
  }
}

function attachCanonical(
  node: ResolvedSpace,
  context: LockReuseContext,
  spaces: Map<SpaceKey, ResolvedSpace>,
  loadOrder: SpaceKey[]
): void {
  if (spaces.has(node.key)) return
  for (const dep of node.deps) {
    const child = context.canonical.get(dep)
    if (!child) throw new Error(`Inconsistent canonical graph: ${dep}`)
    attachCanonical(child, context, spaces, loadOrder)
  }
  spaces.set(node.key, node)
  loadOrder.push(node.key)
}

/**
 * Compute the dependency closure for a set of root space refs.
 */
export async function computeClosure(
  rootRefs: SpaceRefString[],
  options: ClosureOptions
): Promise<ClosureResult> {
  const spaces = new Map<SpaceKey, ResolvedSpace>()
  const loadOrder: SpaceKey[] = []
  const roots: SpaceKey[] = []

  // Track visiting state for cycle detection
  // - not in map: not visited
  // - visiting: in current DFS path (potential cycle)
  // - visited: fully processed
  const visitState = new Map<SpaceKey, 'visiting' | 'visited'>()

  // DFS stack for cycle path reporting
  const visitPath: SpaceKey[] = []

  async function visit(
    ref: SpaceRef,
    parentSpaceType?: 'agent' | 'project' | 'registry',
    oldKey?: SpaceKey
  ): Promise<SpaceKey> {
    // Handle @dev selector specially - uses filesystem instead of git
    const isDev = ref.selector.kind === 'dev'
    // Handle project-local spaces (space:project:<id>)
    const isProjectSpace = ref.projectSpace === true
    // Handle agent-local spaces (space:agent:<id>)
    const isAgentSpace = ref.agentSpace === true

    // Determine this space's type for dependency edge enforcement
    const thisSpaceType: 'agent' | 'project' | 'registry' = isAgentSpace
      ? 'agent'
      : isProjectSpace
        ? 'project'
        : 'registry'

    // Enforce dependency edge rules (AGENT_SPACES_PLAN.md section 7)
    if (parentSpaceType !== undefined) {
      const edge = `${parentSpaceType} -> ${thisSpaceType}`
      if (parentSpaceType === 'registry' && thisSpaceType === 'agent') {
        throw new DisallowedDependencyEdgeError(
          `Disallowed dependency edge: ${edge}. Registry spaces cannot depend on agent-local spaces.`,
          parentSpaceType,
          thisSpaceType
        )
      }
      if (parentSpaceType === 'registry' && thisSpaceType === 'project') {
        throw new DisallowedDependencyEdgeError(
          `Disallowed dependency edge: ${edge}. Registry spaces cannot depend on project-local spaces.`,
          parentSpaceType,
          thisSpaceType
        )
      }
      if (parentSpaceType === 'agent' && thisSpaceType === 'project') {
        throw new DisallowedDependencyEdgeError(
          `Disallowed dependency edge: ${edge}. Agent-local spaces cannot depend on project-local spaces.`,
          parentSpaceType,
          thisSpaceType
        )
      }
      if (parentSpaceType === 'project' && thisSpaceType === 'agent') {
        throw new DisallowedDependencyEdgeError(
          `Disallowed dependency edge: ${edge}. Project-local spaces cannot depend on agent-local spaces.`,
          parentSpaceType,
          thisSpaceType
        )
      }
    }

    // Check if this space is pinned (for selective upgrades)
    const reuse = options.lockReuse
    const oldEntry = validateOldReference(ref, oldKey, reuse)
    const reuseEntry =
      oldEntry && !reuse?.selected?.has(ref.id) && !isDev && !isProjectSpace && !isAgentSpace
        ? oldEntry
        : undefined
    const pinnedCommit = options.pinnedSpaces?.get(ref.id)

    // Resolve the ref to a commit (or use pinned commit, or use dev/project/agent marker)
    let resolved: ResolvedSelector
    let key: SpaceKey

    if (isAgentSpace) {
      // Agent space uses a special marker and reads from agent root
      if (!options.agentRoot) {
        throw new Error(`Agent root is required to resolve agent space: space:agent:${ref.id}`)
      }
      resolved = {
        commit: AGENT_COMMIT_MARKER,
        selector: { kind: 'dev' },
      }
      key = asSpaceKey(ref.id, AGENT_COMMIT_MARKER)
    } else if (isProjectSpace) {
      // Project space uses a special marker and reads from project root
      if (!options.projectRoot) {
        throw new Error(
          `Project root is required to resolve project space: space:project:${ref.id}`
        )
      }
      resolved = {
        commit: PROJECT_COMMIT_MARKER,
        selector: { kind: 'dev' },
      }
      // Build key as "id@project" instead of "id@<commit-prefix>"
      key = asSpaceKey(ref.id, PROJECT_COMMIT_MARKER)
    } else if (isDev) {
      // @dev uses a special marker and reads from filesystem
      resolved = {
        commit: DEV_COMMIT_MARKER,
        selector: { kind: 'dev' },
      }
      // Build key as "id@dev" instead of "id@<commit-prefix>"
      key = asSpaceKey(ref.id, DEV_COMMIT_MARKER)
    } else if (reuseEntry && pinnedCommit === undefined) {
      if (reuse) reuse.reused++
      resolved = {
        commit: reuseEntry.commit,
        selector: ref.selector,
        tag: reuseEntry.resolvedFrom?.tag,
        semver: reuseEntry.resolvedFrom?.semver,
      }
      key = buildSpaceKey(ref.id, resolved.commit)
      if (key !== oldKey) throw new Error(`Inconsistent lock key ${oldKey}; run a full update`)
    } else if (pinnedCommit !== undefined) {
      // Use the pinned commit with a git-pin selector
      resolved = {
        commit: pinnedCommit,
        selector: { kind: 'git-pin', sha: pinnedCommit },
      }
      key = buildSpaceKey(ref.id, resolved.commit)
    } else {
      resolved = await resolveSelector(ref.id, ref.selector, {
        ...options,
        cwd: await resolveImmutableSourceRoot(options.immutableCwd, options.cwd),
      })
      key = buildSpaceKey(ref.id, resolved.commit)
    }

    const canonical = reuse?.canonical.get(key)
    if (canonical) {
      validateCanonicalSource(ref, canonical)
      if (reuse) {
        reuse.reused += Number(!!canonical.lockedEntry)
        attachCanonical(canonical, reuse, spaces, loadOrder)
      }
      return key
    }

    // Check visit state
    const state = visitState.get(key)
    if (state === 'visited') {
      // Already fully processed
      return key
    }
    if (state === 'visiting') {
      // Cycle detected!
      const cycleStart = visitPath.indexOf(key)
      const cyclePath = [...visitPath.slice(cycleStart), key]
      throw new CyclicDependencyError(cyclePath)
    }

    // Mark as visiting
    visitState.set(key, 'visiting')
    visitPath.push(key)

    // Read the manifest based on space type:
    // - Agent spaces: read from <agentRoot>/spaces/<id>/
    // - Project spaces: read from <projectRoot>/spaces/<id>/
    // - @dev refs: read from registry filesystem (cwd)
    // - Others: read from git at specific commit
    let manifest: SpaceManifest
    if (isAgentSpace) {
      // Agent space: read from agent root
      const agentSpacePath = `${options.agentRoot}/spaces/${ref.id}`
      manifest = await readSpaceManifestFromFilesystem(agentSpacePath, options)
    } else if (isProjectSpace) {
      // Project space: read from project root
      const projectSpacePath = `${options.projectRoot}/spaces/${ref.id}`
      manifest = await readSpaceManifestFromFilesystem(projectSpacePath, options)
    } else if (isDev) {
      // @dev: read from registry filesystem
      const manifestLocation = ref.path ?? ref.id
      manifest = await readSpaceManifestFromFilesystem(manifestLocation, options)
    } else {
      // Registry space: read from git
      manifest = await readSpaceManifest(ref.id, resolved.commit, {
        ...options,
        gitOnly: !!reuse?.lock?.spaces[key],
        cwd: await resolveImmutableSourceRoot(options.immutableCwd, options.cwd),
      })
    }

    // Get dependencies
    const depRefs = getSpaceDependencies(manifest)
    const depKeys: SpaceKey[] = []
    const baseline =
      !isDev && !isAgentSpace && !isProjectSpace
        ? (reuse?.lock?.spaces[key] ?? oldEntry)
        : undefined
    if (baseline && reuse) reuse.reused++
    const baselineRefs =
      baseline && baseline.commit !== resolved.commit
        ? getSpaceDependencies(
            await readSpaceManifest(ref.id, baseline.commit, {
              ...options,
              gitOnly: true,
              cwd: await resolveImmutableSourceRoot(options.immutableCwd, options.cwd),
            })
          )
        : depRefs
    if (baseline && baseline.deps.spaces.length !== baselineRefs.length)
      throw new Error(`Inconsistent lock dependencies for ${key}; run a full update`)

    // Visit dependencies in declared order
    for (const depRefString of depRefs) {
      try {
        const depRef = parseSpaceRef(depRefString)
        const associated = baseline
          ? findOldKey(depRef, baselineRefs, baseline.deps.spaces)
          : undefined
        const depKey = await visit(depRef, thisSpaceType, associated)
        depKeys.push(depKey)
      } catch (err) {
        if (err instanceof CyclicDependencyError) {
          throw err
        }
        // Rethrow dependency edge violations directly
        if (err instanceof DisallowedDependencyEdgeError) {
          throw err
        }
        // Wrap resolution errors as missing dependency, preserving the
        // original failure as `cause` so a genuine deep read/parse/IO error
        // (bad manifest TOML, etc.) stays diagnosable rather than being
        // reported as a bare "missing dependency".
        // MissingDependencyError takes (spaceId, dependsOn, { cause })
        throw new MissingDependencyError(ref.id, depRefString, { cause: err })
      }
    }

    // All deps visited, now add this space (postorder)
    // Path depends on space type:
    // - Project spaces: spaces/<id> (relative to project root)
    // - Path refs: use the path from the ref
    // - Registry refs: spaces/<id> (relative to registry)
    const spacePath = ref.path ?? `spaces/${ref.id}`
    const resolvedSpace: ResolvedSpace = {
      key,
      id: ref.id,
      commit: resolved.commit,
      path: spacePath,
      manifest,
      resolvedFrom: resolved,
      deps: depKeys,
      projectSpace: isProjectSpace || undefined,
      agentSpace: isAgentSpace || undefined,
      lockedEntry: reuse?.lock?.spaces[key],
    }

    reuse?.canonical.set(key, resolvedSpace)
    spaces.set(key, resolvedSpace)
    loadOrder.push(key)

    // Mark as fully visited
    visitPath.pop()
    visitState.set(key, 'visited')

    return key
  }

  // Process all root refs in declared order
  for (const rootRefString of rootRefs) {
    const rootRef = parseSpaceRef(rootRefString)
    const oldRoot = options.oldRoots
      ? findOldKey(rootRef, options.oldRoots.refs, options.oldRoots.keys)
      : undefined
    const rootKey = await visit(rootRef, undefined, oldRoot)
    roots.push(rootKey)
  }

  return { spaces, loadOrder, roots }
}

/**
 * Get a space from the closure by key.
 */
export function getSpace(closure: ClosureResult, key: SpaceKey): ResolvedSpace | undefined {
  return closure.spaces.get(key)
}

/**
 * Get all spaces in load order.
 */
export function getSpacesInOrder(closure: ClosureResult): ResolvedSpace[] {
  return closure.loadOrder
    .map((key) => closure.spaces.get(key))
    .filter((s): s is ResolvedSpace => s !== undefined)
}

/**
 * Check if a space is a root (directly specified in compose).
 */
export function isRoot(closure: ClosureResult, key: SpaceKey): boolean {
  return closure.roots.includes(key)
}

/**
 * Get the dependents of a space (spaces that depend on it).
 */
export function getDependents(closure: ClosureResult, key: SpaceKey): SpaceKey[] {
  const dependents: SpaceKey[] = []
  for (const [k, space] of closure.spaces) {
    if (space.deps.includes(key)) {
      dependents.push(k)
    }
  }
  return dependents
}
