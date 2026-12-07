/**
 * Project manifest (project-agents.toml) parser
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import TOML from '@iarna/toml'

import { ConfigFileNotFoundError, ConfigParseError, ConfigValidationError } from '../errors.js'
import type { ValidationError } from '../schemas/index.js'
import { validateProjectManifest } from '../schemas/index.js'
import { HARNESS_IDS, isHarnessId } from '../types/harness.js'
import type { ProjectManifest } from '../types/targets.js'

/** Default filename for project manifest */
export const TARGETS_FILENAME = 'project-agents.toml'
const LEGACY_TARGETS_FILENAME = 'asp-targets.toml'

/** Select the project manifest path, defaulting to the canonical path for a new project. */
export function projectTargetsPath(projectRoot: string): string {
  const canonical = join(projectRoot, TARGETS_FILENAME)
  if (existsSync(canonical)) return canonical
  const legacy = join(projectRoot, LEGACY_TARGETS_FILENAME)
  return existsSync(legacy) ? legacy : canonical
}

/**
 * Parse a project-agents.toml file content into a validated ProjectManifest
 *
 * @param content - Raw TOML string content
 * @param filePath - Path to the file (for error messages)
 * @returns Validated ProjectManifest
 * @throws ConfigParseError if TOML parsing fails
 * @throws ConfigValidationError if schema validation fails
 */
export function parseTargetsToml(content: string, filePath?: string): ProjectManifest {
  const source = filePath ?? TARGETS_FILENAME

  // Parse TOML
  let parsed: unknown
  try {
    parsed = TOML.parse(content)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new ConfigParseError(`Failed to parse TOML: ${message}`, source)
  }

  // Validate against schema
  const result = validateProjectManifest(parsed)
  if (!result.valid) {
    throw new ConfigValidationError(`Invalid ${basename(source)}`, source, result.errors)
  }

  // Default missing targets to {} so a marker-only file (schema = 2) is valid.
  if (!result.data.targets) {
    result.data.targets = {}
  }

  const errors: ValidationError[] = []
  for (const [targetName, target] of Object.entries(result.data.targets)) {
    if (target.priming !== undefined && target.priming_append !== undefined) {
      errors.push({
        path: `/targets/${targetName}`,
        message: 'cannot set both priming and priming_append',
        keyword: 'conflict',
        params: {},
      })
    }
    // Semantic selection validation: the JSON schema checks key membership
    // and value kinds, but the closed harness vocabulary and the
    // provider/model split are enforced here at the first typed boundary.
    // Provider/model compatibility itself resolves in the central compiler
    // resolver, never here.
    const harness = target.provisioning?.harness
    if (harness !== undefined && !isHarnessId(harness)) {
      errors.push({
        path: `/targets/${targetName}/provisioning/harness`,
        message: `unsupported harness "${harness}"; valid harness ids: ${HARNESS_IDS.join(', ')}`,
        keyword: 'enum',
        params: {},
      })
    }
    const model = target.provisioning?.model
    if (model?.includes('/')) {
      errors.push({
        path: `/targets/${targetName}/provisioning/model`,
        message: `provider-prefixed model "${model}" is rejected; set model_provider and model separately`,
        keyword: 'pattern',
        params: {},
      })
    }
  }
  if (errors.length > 0) {
    throw new ConfigValidationError(`Invalid ${basename(source)}`, source, errors)
  }

  return result.data
}

/**
 * Read and parse a project-agents.toml file from disk
 *
 * @param filePath - Path to the project-agents.toml file
 * @returns Validated ProjectManifest
 */
export async function readTargetsToml(filePath: string): Promise<ProjectManifest> {
  try {
    const content = await readFile(filePath, 'utf8')
    return parseTargetsToml(content, filePath)
  } catch (err) {
    if (err instanceof ConfigParseError || err instanceof ConfigValidationError) {
      throw err
    }
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new ConfigFileNotFoundError(filePath)
    }
    const message = err instanceof Error ? err.message : String(err)
    throw new ConfigParseError(`Failed to read file: ${message}`, filePath)
  }
}

/**
 * Serialize a ProjectManifest to TOML string
 *
 * @param manifest - ProjectManifest to serialize
 * @returns TOML string
 */
export function serializeTargetsToml(manifest: ProjectManifest): string {
  const clean = JSON.parse(JSON.stringify(manifest))
  return TOML.stringify(clean)
}

/** Result of validating an ASP target */
export interface ValidateTargetResult {
  /** Whether the target is valid */
  valid: boolean
  /** Error message if invalid */
  error?: string | undefined
  /** The project manifest if successfully loaded */
  manifest?: ProjectManifest | undefined
  /** Available target names (for error messages) */
  availableTargets?: string[] | undefined
}

/**
 * Validate that an ASP target exists and is valid in a directory
 *
 * @param directory - Path to the project directory
 * @param targetName - Name of the target to validate
 * @returns Validation result
 */
export async function validateTarget(
  directory: string,
  targetName: string
): Promise<ValidateTargetResult> {
  const targetsPath = projectTargetsPath(directory)

  // Try to read and parse project-agents.toml
  let manifest: ProjectManifest
  try {
    manifest = await readTargetsToml(targetsPath)
  } catch (err) {
    if (err instanceof ConfigFileNotFoundError) {
      return { valid: false, error: `No ${TARGETS_FILENAME} found in ${directory}` }
    }
    if (err instanceof ConfigParseError) {
      return { valid: false, error: err.message }
    }
    if (err instanceof ConfigValidationError) {
      const msgs = err.validationErrors.map((e) => `${e.path}: ${e.message}`).join(', ')
      return { valid: false, error: `Invalid ${basename(targetsPath)}: ${msgs}` }
    }
    return { valid: false, error: `Failed to read ${targetsPath}: ${err}` }
  }

  // Check if target exists
  const availableTargets = Object.keys(manifest.targets)
  if (!manifest.targets[targetName]) {
    return {
      valid: false,
      error: `Target "${targetName}" not found in ${basename(targetsPath)}`,
      manifest,
      availableTargets,
    }
  }

  return { valid: true, manifest, availableTargets }
}
