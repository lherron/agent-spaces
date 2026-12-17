import type { SpaceRefString } from './refs.js'
import type { ProvisioningSettings } from './targets.js'

export type RunMode = 'query' | 'heartbeat' | 'task' | 'maintenance'

/** Closed suffix namespace reserved by every declared placement home base. */
export const ROSTER_SLOT_TOKENS = [
  'nova',
  'comet',
  'pulsar',
  'quasar',
  'meteor',
  'aurora',
  'zenith',
  'eclipse',
  'orbit',
  'cosmos',
] as const

export interface AgentIdentity {
  /** Public HTTPS image URL used by human-facing consumers. */
  avatar?: string | undefined
  display?: string | undefined
  /** Default role used by scope resolution for task-bearing handles that omit a role. */
  role?: string | undefined
}

export interface AgentProfileInstructions {
  base?: string[] | undefined
  modes?: Partial<Record<RunMode, string[]>> | undefined
}

export interface AgentProfileSpaces {
  base?: SpaceRefString[] | undefined
  modes?: Partial<Record<RunMode, SpaceRefString[]>> | undefined
}

export interface AgentProfileTarget {
  compose: SpaceRefString[]
}

export interface AgentProfileSession {
  metadata?: Record<string, unknown> | undefined
  additionalContext?: string[] | undefined
  additionalExec?: string[] | undefined
}

/**
 * `participant-only`: HRC never launches this agent. Its seat is hosted
 * elsewhere and joins HRC as a direct participant; compiles are refused.
 */
export type AgentPlacementLaunch = 'participant-only'

/** Source-shaped federation placement declaration from agent-profile.toml. */
export interface AgentProfilePlacement {
  /** Absent means HRC may launch the agent. */
  launch?: AgentPlacementLaunch | undefined
  pins: Record<string, string>
  homes: Record<string, string>
}

export interface AgentRuntimeProfile {
  version: 4
  /** Declares that this agent may exercise operator-only host capabilities. */
  operator?: boolean | undefined
  /** Base profile declarations for the inspection roster. */
  seats?: { thread?: boolean | undefined } | undefined
  placement?: AgentProfilePlacement | undefined
  provisioning?: ProvisioningSettings | undefined
  identity?: AgentIdentity | undefined
  priming?: string | undefined
  priming_file?: string | undefined
  /**
   * Text added after the profile's priming, keyed by exact project ID. The ID is
   * the seat's assigned project, never the directory name. A target's `priming`
   * replaces the result; its `priming_append` follows it.
   */
  priming_append_by_project?: Record<string, string> | undefined
  instructions?: AgentProfileInstructions | undefined
  session?: AgentProfileSession | undefined
  spaces?: AgentProfileSpaces | undefined
  targets?: Record<string, AgentProfileTarget> | undefined
}
