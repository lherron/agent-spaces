import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { fail } from './fail.ts'

const require = createRequire(import.meta.url)

/**
 * Photon 0.3.4 uses this exact CommonJS loader. Bun otherwise bakes its
 * build-host __dirname into a compiled executable, which is neither hermetic
 * nor compatible with the sibling asset layout used by our immutable release.
 */
const PHOTON_NODE_PACKAGE = '@silvia-odwyer/photon-node'
const PHOTON_NODE_VERSION = '0.3.4'
export const PHOTON_WASM_FILENAME = 'photon_rs_bg.wasm'
const PHOTON_LOADER_PATH = require.resolve(`${PHOTON_NODE_PACKAGE}/photon_rs.js`)
export const PHOTON_WASM_SOURCE = join(dirname(PHOTON_LOADER_PATH), PHOTON_WASM_FILENAME)
const PHOTON_LOADER_SOURCE = "const path = require('path').join(__dirname, 'photon_rs_bg.wasm');"
const PHOTON_LOADER_REPLACEMENT =
  "const path = require('path').join(require('path').dirname(process.execPath), 'photon_rs_bg.wasm');"

function escapedRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build-only closure repair for Photon 0.3.4. This is intentionally a Bun
 * plugin, not an esbuild plugin: esbuild is not in the worker closure and
 * must not become a runtime dependency merely to rewrite one source module.
 */
export function photonWasmLoaderPlugin(): { plugin: Bun.Plugin; assertTransformed(): void } {
  const packageJson = JSON.parse(
    readFileSync(require.resolve(`${PHOTON_NODE_PACKAGE}/package.json`), 'utf8')
  ) as { version?: unknown }
  if (packageJson.version !== PHOTON_NODE_VERSION) {
    fail(
      `unsupported ${PHOTON_NODE_PACKAGE} version: expected ${PHOTON_NODE_VERSION}, got ${String(packageJson.version)}`
    )
  }
  const source = readFileSync(PHOTON_LOADER_PATH, 'utf8')
  const loaderOccurrences = source.split(PHOTON_LOADER_SOURCE).length - 1
  if (loaderOccurrences !== 1) {
    fail(
      `${PHOTON_NODE_PACKAGE}@${PHOTON_NODE_VERSION} loader shape changed; refusing unscoped wasm rewrite`
    )
  }
  let transformed = false
  return {
    plugin: {
      name: 'asp-release-photon-wasm-loader',
      setup(build) {
        build.onLoad({ filter: new RegExp(`^${escapedRegExp(PHOTON_LOADER_PATH)}$`) }, () => {
          transformed = true
          return {
            contents: source.replace(PHOTON_LOADER_SOURCE, PHOTON_LOADER_REPLACEMENT),
            loader: 'js',
          }
        })
      },
    },
    assertTransformed() {
      if (!transformed) {
        fail(`${PHOTON_NODE_PACKAGE}@${PHOTON_NODE_VERSION} was not in agent-harness closure`)
      }
    },
  }
}
