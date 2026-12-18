import { describe, expect, test } from 'bun:test'
import type { PiProviderModelCatalogEntry } from '../src/index'
import {
  PI_PROVIDER_MODEL_CATALOG,
  findPiProviderModelCatalogEntry,
  resolveModelFamily,
} from '../src/index'

describe('resolveModelFamily', () => {
  test('resolves aliases within their provider and preserves other model names', () => {
    for (const provider of ['openai', 'openai-codex']) {
      expect(resolveModelFamily(provider, 'sol')).toBe('gpt-6.2-sol')
      expect(resolveModelFamily(provider, 'astra')).toBe('gpt-6.3-astra')
      expect(resolveModelFamily(provider, 'terra')).toBe('gpt-6.1-terra')
      expect(resolveModelFamily(provider, 'luna')).toBe('gpt-6-luna')
      expect(resolveModelFamily(provider, 'gpt-5.6-terra')).toBe('gpt-5.6-terra')
      expect(resolveModelFamily(provider, 'neon')).toBe('neon')
    }
    expect(resolveModelFamily('google', 'neon')).toBe('gemini-4-neon')
    expect(resolveModelFamily('google', 'argon')).toBe('gemini-4-argon')
    expect(resolveModelFamily('google', 'hydrogen')).toBe('gemini-4-hydrogen')
    expect(resolveModelFamily('google', 'carbon')).toBe('gemini-4-carbon')
    expect(resolveModelFamily('google', 'helium')).toBe('gemini-helium')
    expect(resolveModelFamily('google', 'flash')).toBe('gemini-3.8-flash')
    expect(resolveModelFamily('google', 'sol')).toBe('sol')
    expect(resolveModelFamily('anthropic', 'opus[1m]')).toBe('opus[1m]')
    expect(resolveModelFamily('openai', 'unknown-family')).toBe('unknown-family')
  })
})

describe('PI_PROVIDER_MODEL_CATALOG', () => {
  test('keeps API-key and OAuth model identities explicit without a harness route', () => {
    const catalog: readonly PiProviderModelCatalogEntry[] = PI_PROVIDER_MODEL_CATALOG
    expect(PI_PROVIDER_MODEL_CATALOG).toEqual(
      expect.arrayContaining([
        {
          alias: 'openai-codex/gpt-5.6-sol',
          modelProvider: 'openai-codex',
          piProvider: 'openai-codex',
          piModelId: 'openai-codex/gpt-5.6-sol',
          authMode: 'oauth',
        },
        {
          alias: 'anthropic-max/claude-sonnet-4-5',
          modelProvider: 'anthropic-max',
          piProvider: 'anthropic',
          piModelId: 'anthropic/claude-sonnet-4-5',
          authMode: 'oauth',
        },
      ])
    )
    expect(
      findPiProviderModelCatalogEntry('anthropic-max', 'anthropic-max/claude-sonnet-4-5')
    ).toEqual({
      alias: 'anthropic-max/claude-sonnet-4-5',
      modelProvider: 'anthropic-max',
      piProvider: 'anthropic',
      piModelId: 'anthropic/claude-sonnet-4-5',
      authMode: 'oauth',
    })
    expect(catalog).toBe(PI_PROVIDER_MODEL_CATALOG)
  })
})
