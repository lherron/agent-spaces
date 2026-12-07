/**
 * spaces-core
 *
 * Core library for Agent Spaces v2
 * Provides types, schemas, config parsing, errors, locks, and atomic writes.
 */

// Types
export * from './types/index.js'

// Compile-time clock (single blessed ambient-clock fallback for the config plane)
export { resolveNowDate, resolveNowIso, resolveNowMs } from './compile-clock.js'

export {
  buildCodexAppServerLaunchDescriptor,
  DEFAULT_CODEX_ENABLED_FEATURES,
  type CodexAppServerLaunchDescriptor,
} from './codex-launch.js'

// Schemas
export {
  distTagsSchema,
  lockSchema,
  spaceSchema,
  targetsSchema,
  validateDistTagsFile,
  validateLockFile,
  validateProjectManifest,
  validateSpaceManifest,
} from './schemas/index.js'
export type { ValidationError, ValidationResult } from './schemas/index.js'

// Merge helpers
export {
  mergeAgentWithProjectTarget,
  mergePrimingPrompt,
  resolveAgentPrimingPrompt,
  resolveEffectiveCompose,
  toSelectionLayers,
} from './merge/agent-project-merge.js'
export type {
  EffectiveTargetConfig,
  MergedSelectionLayers,
  SelectionWireLayer,
} from './merge/agent-project-merge.js'

// Config parsers
export {
  LOCK_FILENAME,
  lockFileExists,
  parseAgentProfile,
  parseLockJson,
  parseSpaceToml,
  parseTargetsToml,
  readLockJson,
  readSpaceToml,
  readTargetsToml,
  serializeLockJson,
  serializeSpaceToml,
  serializeTargetsToml,
  TARGETS_FILENAME,
  projectTargetsPath,
  validateTarget,
  updateTargetComposeToml,
} from './config/index.js'
export type { ComposeEditResult, ValidateTargetResult } from './config/index.js'

// Errors
export {
  AspError,
  ClaudeError,
  ClaudeInvocationError,
  ClaudeNotFoundError,
  ConfigError,
  ConfigParseError,
  ConfigValidationError,
  CyclicDependencyError,
  GitError,
  IntegrityError,
  isAspError,
  isClaudeError,
  isConfigError,
  isGitError,
  isPiError,
  isResolutionError,
  isStoreError,
  LockError,
  LockTimeoutError,
  MaterializationError,
  MaterializationHygieneError,
  MissingDependencyError,
  PiBundleError,
  PiError,
  PiInvocationError,
  PiNotFoundError,
  RefParseError,
  ResolutionError,
  SelectorResolutionError,
  SnapshotError,
  StoreError,
} from './errors.js'
export type { HygieneGateFinding } from './errors.js'

// Locks
export {
  acquireLock,
  getProjectLockPath,
  getStoreLockPath,
  isLocked,
  LOCK_FILES,
  withLock,
  withProjectLock,
  withStoreLock,
} from './locks.js'
export type { LockHandle, LockOptions, ReleaseFn } from './locks.js'

// Model constants
export * from './models.js'

// Atomic file operations
export {
  atomicDir,
  atomicWrite,
  atomicWriteJson,
  copyDir,
  copyFile,
  linkOrCopy,
} from './atomic.js'
export type { AtomicWriteOptions } from './atomic.js'
