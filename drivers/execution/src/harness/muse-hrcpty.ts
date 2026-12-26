import type { HarnessAdapter } from 'spaces-config'
import { MUSE_HRCPTY_MODEL_IDS } from 'spaces-runtime-contracts'

function requiresRaspd(): never {
  throw new Error('unsupported_harness: Muse hrcpty compilation requires raspd.')
}

export const museHrcptyAdapter: HarnessAdapter = {
  id: 'muse-hrcpty',
  name: 'Muse Code (hrcpty)',
  models: MUSE_HRCPTY_MODEL_IDS.map((id, index) => ({ id, name: id, default: index === 0 })),
  async detect() {
    const override = process.env['ASP_MUSE_PATH']
    const path = override && override.length > 0 ? override : Bun.which('muse')
    return path
      ? { available: true, path }
      : { available: false, error: 'muse was not found on PATH' }
  },
  validateSpace: requiresRaspd,
  materializeSpace: requiresRaspd,
  composeTarget: requiresRaspd,
  buildRunArgs: requiresRaspd,
  getTargetOutputPath: requiresRaspd,
  loadTargetBundle: requiresRaspd,
  getRunEnv: requiresRaspd,
  getDefaultRunOptions: requiresRaspd,
}
