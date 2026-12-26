import type { HarnessSdkSpec } from 'spaces-harness-broker-protocol'

export const ANTIGRAVITY_MODEL_IDS = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-helium',
] as const

export const MUSE_HRCPTY_MODEL_IDS = [
  'muse-wonder-1.0',
  'muse-ember-1.1',
  'muse-spark-1.3',
] as const

const OPENAI_MODEL_FAMILIES: ReadonlyMap<string, string> = new Map([
  ['sol', 'gpt-6.2-sol'],
  ['astra', 'gpt-6.3-astra'],
  ['terra', 'gpt-6.1-terra'],
  ['luna', 'gpt-6-luna'],
])

const GOOGLE_MODEL_FAMILIES: ReadonlyMap<string, string> = new Map([
  ['neon', 'gemini-4-neon'],
  ['hydrogen', 'gemini-4-hydrogen'],
  ['carbon', 'gemini-4-carbon'],
  ['helium', 'gemini-helium'],
])

const META_MODEL_FAMILIES: ReadonlyMap<string, string> = new Map([
  ['wonder', 'muse-wonder-1.0'],
  ['ember', 'muse-ember-1.1'],
  ['spark', 'muse-spark-1.3'],
])

/** Resolve version-free model families within the selected provider. */
export function resolveModelFamily(provider: string, model: string): string {
  if (provider === 'openai' || provider === 'openai-codex') {
    return OPENAI_MODEL_FAMILIES.get(model) ?? model
  }
  if (provider === 'google') return GOOGLE_MODEL_FAMILIES.get(model) ?? model
  if (provider === 'meta') return META_MODEL_FAMILIES.get(model) ?? model
  return model
}

/**
 * Provider-qualified Pi model metadata shared by Pi materialization paths.
 *
 * This is deliberately not a harness-selection catalog: it contains no
 * harness identity, driver, lifecycle, presentation, or transport choice.
 */
export type PiProviderModelCatalogEntry = {
  /** Registry-qualified model reference accepted by Pi. */
  alias: string
  /** Provider domain that owns the requested model alias. */
  modelProvider: string
  /** Provider identifier supplied to Pi's ModelRuntime. */
  piProvider: string
  /** Provider-qualified model identifier supplied to Pi's ModelRuntime. */
  piModelId: string
  /** Credential universe explicitly selected by the model alias. */
  authMode: HarnessSdkSpec['authMode']
}

const OPENAI_PI_MODEL_IDS = [
  'gpt-6.2-sol',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.3-codex',
  'gpt-5.3',
  'gpt-5.2-codex',
  'gpt-5.2',
] as const

const ANTHROPIC_PI_MODEL_IDS = ['claude-sonnet-4-5'] as const

const OPENAI_PI_PROVIDER_MODELS: readonly PiProviderModelCatalogEntry[] =
  OPENAI_PI_MODEL_IDS.flatMap((piModelId) => [
    {
      alias: `openai/${piModelId}`,
      modelProvider: 'openai',
      piProvider: 'openai',
      piModelId: `openai/${piModelId}`,
      authMode: 'api-key',
    },
    {
      alias: `openai-codex/${piModelId}`,
      modelProvider: 'openai-codex',
      piProvider: 'openai-codex',
      piModelId: `openai-codex/${piModelId}`,
      authMode: 'oauth',
    },
  ])

const ANTHROPIC_PI_PROVIDER_MODELS: readonly PiProviderModelCatalogEntry[] =
  ANTHROPIC_PI_MODEL_IDS.flatMap((piModelId) => [
    {
      alias: `anthropic/${piModelId}`,
      modelProvider: 'anthropic',
      piProvider: 'anthropic',
      piModelId: `anthropic/${piModelId}`,
      authMode: 'api-key',
    },
    {
      alias: `anthropic-max/${piModelId}`,
      modelProvider: 'anthropic-max',
      piProvider: 'anthropic',
      piModelId: `anthropic/${piModelId}`,
      authMode: 'oauth',
    },
  ])

export const PI_PROVIDER_MODEL_CATALOG: readonly PiProviderModelCatalogEntry[] = [
  ...OPENAI_PI_PROVIDER_MODELS,
  ...ANTHROPIC_PI_PROVIDER_MODELS,
]

export function findPiProviderModelCatalogEntry(
  modelProvider: string,
  alias: string
): PiProviderModelCatalogEntry | undefined {
  const prefix = `${modelProvider}/`
  if (!alias.startsWith(prefix)) return undefined
  const modelId = `${prefix}${resolveModelFamily(modelProvider, alias.slice(prefix.length))}`
  return PI_PROVIDER_MODEL_CATALOG.find(
    (model) => model.modelProvider === modelProvider && model.alias === modelId
  )
}
