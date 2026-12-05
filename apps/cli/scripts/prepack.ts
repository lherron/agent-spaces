// WHY: Bun's resolver refuses to walk up into nested node_modules for bare
// imports, so published workspace-bundled artifacts must carry fully relative
// specifiers. This script copies workspace dist output into ./node_modules/
// and rewrites every bare workspace import under bundled dirs, apps/cli/dist,
// and the root shim entrypoints to point at the bundled payload by relative path.
//
// `--into <dir>` does all of that to a staged copy of this package instead
// (the publisher's path), so the checkout is never written. Without it the
// npm lifecycle runs in place and postpack restores the backup.

import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_ROOT = dirname(HERE)
const intoIndex = process.argv.indexOf('--into')
if (intoIndex !== -1 && !process.argv[intoIndex + 1]) throw new Error('--into needs a directory')
const STAGED_ROOT = intoIndex === -1 ? undefined : resolve(process.argv[intoIndex + 1] as string)
// The package being rewritten; workspace sources always resolve from CLI_ROOT.
const PACK_ROOT = STAGED_ROOT ?? CLI_ROOT
const BUNDLED = join(PACK_ROOT, 'node_modules')
const BACKUP = join(CLI_ROOT, '.asp-prepack-backup')

const WORKSPACES: Array<{ src: string; dest: string; includeBin?: boolean }> = [
  { src: '../../core/config', dest: 'spaces-config' },
  { src: '../../core/runtime', dest: 'spaces-runtime' },
  { src: '../../contracts/harness-broker-client', dest: 'spaces-harness-broker-client' },
  { src: '../../contracts/harness-broker-protocol', dest: 'spaces-harness-broker-protocol' },
  { src: '../../drivers/harness-claude', dest: 'spaces-harness-claude' },
  { src: '../../drivers/harness-pi', dest: 'spaces-harness-pi' },
  { src: '../../drivers/harness-pi-sdk', dest: 'spaces-harness-pi-sdk' },
  { src: '../../drivers/harness-codex', dest: 'spaces-harness-codex' },
  { src: '../../drivers/harness-muse', dest: 'spaces-harness-muse' },
  { src: '../../drivers/execution', dest: 'spaces-execution' },
  { src: '../../contracts/spaces-runtime-contracts', dest: 'spaces-runtime-contracts' },
  { src: '../../compiler/agent-spaces', dest: 'agent-spaces' },
  { src: '../../contracts/agent-scope', dest: 'agent-scope' },
  { src: '../cli-kit', dest: 'cli-kit' },
  { src: '../../harness/agent-harness', dest: 'agent-harness', includeBin: true },
  { src: '../../harness/agent-harness-runtime', dest: 'agent-harness-runtime' },
]

const SPECIFIER_TARGETS: Record<string, string> = {
  'spaces-config': 'spaces-config/dist/index.js',
  'spaces-config/path-markers': 'spaces-config/dist/path-markers/index.js',
  'spaces-config/usage-metrics': 'spaces-config/dist/usage-metrics/index.js',
  'spaces-runtime': 'spaces-runtime/dist/index.js',
  'spaces-runtime/session': 'spaces-runtime/dist/session/index.js',
  'spaces-harness-broker-client': 'spaces-harness-broker-client/dist/index.js',
  'spaces-harness-broker-protocol': 'spaces-harness-broker-protocol/dist/index.js',
  'spaces-harness-claude': 'spaces-harness-claude/dist/index.js',
  'spaces-harness-claude/claude': 'spaces-harness-claude/dist/claude/index.js',
  'spaces-harness-claude/agent-sdk': 'spaces-harness-claude/dist/agent-sdk/index.js',
  'spaces-harness-codex': 'spaces-harness-codex/dist/index.js',
  'spaces-harness-codex/codex-session': 'spaces-harness-codex/dist/codex-session/index.js',
  'spaces-harness-muse': 'spaces-harness-muse/dist/index.js',
  'spaces-harness-pi': 'spaces-harness-pi/dist/index.js',
  'spaces-harness-pi-sdk': 'spaces-harness-pi-sdk/dist/index.js',
  'spaces-harness-pi-sdk/adapter': 'spaces-harness-pi-sdk/dist/adapters/pi-sdk-adapter.js',
  'spaces-harness-pi-sdk/pi-session': 'spaces-harness-pi-sdk/dist/pi-session/index.js',
  'spaces-execution': 'spaces-execution/dist/index.js',
  'spaces-runtime-contracts': 'spaces-runtime-contracts/dist/index.js',
  'agent-spaces': 'agent-spaces/dist/index.js',
  'agent-scope': 'agent-scope/dist/index.js',
  'agent-harness': 'agent-harness/dist/index.js',
  'agent-harness-runtime': 'agent-harness-runtime/dist/index.js',
  'cli-kit': 'cli-kit/dist/index.js',
}

const SHIMS = [
  'engine.js',
  'runtime.js',
  'core.js',
  'resolver.js',
  'store.js',
  'materializer.js',
  'git.js',
  'claude.js',
  'lint.js',
]

async function backupMutableFiles() {
  try {
    await mkdir(BACKUP)
  } catch {
    throw new Error(
      `${BACKUP} already exists; run bun scripts/postpack.ts before starting another pack`
    )
  }

  try {
    await cp(join(CLI_ROOT, 'package.json'), join(BACKUP, 'package.json'))
    await cp(join(CLI_ROOT, 'dist'), join(BACKUP, 'dist'), { recursive: true })
    for (const shim of SHIMS) {
      await cp(join(CLI_ROOT, shim), join(BACKUP, shim))
    }
  } catch (error) {
    await rm(BACKUP, { recursive: true, force: true })
    throw error
  }
}

const BARE_IMPORT_RE =
  /((?:from|import)\s*['"])(spaces-[a-z][a-z-]*(?:\/[a-z][a-z-]*)?|agent-spaces(?:\/turn-support)?|agent-scope|agent-harness(?:-runtime)?|cli-kit)(['"])/g

async function copyWorkspaces() {
  for (const { src, dest, includeBin } of WORKSPACES) {
    const destDir = join(BUNDLED, dest)
    await rm(destDir, { recursive: true, force: true })
    await mkdir(destDir, { recursive: true })
    const srcDir = join(CLI_ROOT, src)
    await cp(join(srcDir, 'dist'), join(destDir, 'dist'), { recursive: true })
    await cp(join(srcDir, 'package.json'), join(destDir, 'package.json'))
    if (includeBin) await cp(join(srcDir, 'bin'), join(destDir, 'bin'), { recursive: true })
  }
}

async function* walkJs(dir: string): AsyncGenerator<string> {
  let entries: Awaited<ReturnType<typeof readdir>>
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) yield* walkJs(p)
    else if (entry.isFile() && p.endsWith('.js')) yield p
  }
}

function computeRelative(fromFile: string, spec: string): string | null {
  const target = SPECIFIER_TARGETS[spec]
  if (!target) return null
  const absTarget = join(BUNDLED, target)
  let rel = relative(dirname(fromFile), absTarget)
  if (!rel.startsWith('.')) rel = `./${rel}`
  return rel.split(sep).join('/')
}

async function rewriteFile(filePath: string) {
  const src = await readFile(filePath, 'utf8')
  let changed = false
  const out = src.replace(BARE_IMPORT_RE, (m, pre, spec, post) => {
    const rel = computeRelative(filePath, spec)
    if (!rel) return m
    changed = true
    return `${pre}${rel}${post}`
  })
  if (changed) await writeFile(filePath, out)
}

async function stripBunExportCondition() {
  // The `bun` export condition points at ./src/*.ts which is not shipped
  // (not in files) and would shadow `import` for Bun consumers. Drop it
  // so published consumers resolve to ./dist/*.js. Postpack restores the
  // exact prepack snapshot.
  // Also demote bundled workspace packages from dependencies to
  // optionalDependencies in the published manifest so Bun consumers
  // (which do not honor bundleDependencies) soft-fail registry resolution
  // and pick up the bundled node_modules at import time. Committed manifest
  // keeps them in dependencies so check-manifest-edges stays green.
  const pkgPath = join(PACK_ROOT, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  if (pkg.exports) {
    for (const key of Object.keys(pkg.exports)) {
      const v = pkg.exports[key]
      if (v && typeof v === 'object' && 'bun' in v) {
        const { bun: _, ...rest } = v
        pkg.exports[key] = rest
      }
    }
  }
  const bundled: string[] = Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []
  if (bundled.length > 0 && pkg.dependencies) {
    pkg.optionalDependencies ||= {}
    for (const name of bundled) {
      if (name in pkg.dependencies) {
        pkg.optionalDependencies[name] = pkg.dependencies[name]
        delete pkg.dependencies[name]
      }
    }
  }
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}

async function main() {
  if (!STAGED_ROOT) await backupMutableFiles()
  await copyWorkspaces()

  for (const { dest } of WORKSPACES) {
    for await (const f of walkJs(join(BUNDLED, dest, 'dist'))) {
      await rewriteFile(f)
    }
  }
  for await (const f of walkJs(join(PACK_ROOT, 'dist'))) await rewriteFile(f)
  for (const shim of SHIMS) await rewriteFile(join(PACK_ROOT, shim))

  await stripBunExportCondition()
}

await main()
