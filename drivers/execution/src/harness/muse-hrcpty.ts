import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import type { HarnessAdapter } from 'spaces-config'
import { MUSE_HRCPTY_MODEL_IDS } from 'spaces-runtime-contracts'

function requiresRaspd(): never {
  throw new Error('unsupported_harness: Muse hrcpty compilation requires raspd.')
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export const museHrcptyAdapter: HarnessAdapter = {
  id: 'muse-hrcpty',
  name: 'Muse Code (hrcpty)',
  models: MUSE_HRCPTY_MODEL_IDS.map((id, index) => ({ id, name: id, default: index === 0 })),
  async detect() {
    const override = process.env['ASP_MUSE_PATH']
    if (override && override.length > 0) {
      return (await isExecutableFile(override))
        ? { available: true, path: override }
        : { available: false, error: `ASP_MUSE_PATH is not an executable file: ${override}` }
    }
    const path = Bun.which('muse')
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
