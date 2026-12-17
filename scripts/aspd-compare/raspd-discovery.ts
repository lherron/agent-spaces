import { createHash } from 'node:crypto'

/** Explicit raspd departures from Bun: discovery (T-13018 section 3), and the
 * Claude system prompt, which raspd passes by file where Bun put it on argv.
 * Assert both sides' exact values before removing them from the parity diff;
 * report the values, as the runner reports version.frontDoor's declared extra.
 */
export const REFUSED_CAPABILITIES = [
  'prepareProcessInvocation',
  'prepareProcessInvocationTaskContext',
] as const

const PROMPT_FILE_FLAGS = new Set<unknown>(['--system-prompt-file', '--append-system-prompt-file'])

export function takeRaspdDiscoveryDifferences(
  bun: Map<string, unknown>,
  raspd: Map<string, unknown>
) {
  const declared: Record<string, { bun: unknown; raspd: unknown }> = {}
  const violations: string[] = []
  for (const [path, value] of raspd) {
    const capability = path.match(/\.capabilities\.(?:aspc\.)?([^.[\]]+)$/)?.[1]
    if (REFUSED_CAPABILITIES.some((key) => key === capability)) {
      const original = bun.get(path)
      if (original !== true || value !== false)
        violations.push(`${path}: expected Bun true and raspd false, got ${original}/${value}`)
      declared[path] = { bun: original, raspd: value }
      bun.delete(path)
      raspd.delete(path)
    } else if (/\.ops\[\d+\]\.supported$/.test(path)) {
      const op = raspd.get(path.replace(/supported$/, 'op'))
      const expected = !REFUSED_CAPABILITIES.some((key) => `aspc.${key}` === op)
      if (bun.has(path) || typeof op !== 'string' || value !== expected)
        violations.push(`${path}: invalid supported declaration for ${op}: ${value}`)
      declared[path] = { bun: undefined, raspd: value }
      raspd.delete(path)
    } else if (/\.args\[\d+\]$/.test(path) && PROMPT_FILE_FLAGS.has(value)) {
      const next = path.replace(/\[(\d+)\]$/, (_, i) => `[${Number(i) + 1}]`)
      const [inline, file] = [bun.get(next), raspd.get(next)]
      const hash = createHash('sha256').update(String(inline)).digest('hex')
      if (
        `${bun.get(path)}-file` !== value ||
        !String(file).endsWith(`/system-prompts/${hash.slice(0, 2)}/${hash}/system-prompt.md`)
      )
        violations.push(`${path}: ${value} ${file} is not Bun's ${bun.get(path)} by file`)
      for (const key of [path, next]) {
        declared[key] = { bun: bun.get(key), raspd: raspd.get(key) }
        bun.delete(key)
        raspd.delete(key)
      }
    }
  }
  return { declared, violations }
}

const SEAT_PATH_ENV = new Set<unknown>(['CLAUDE_ENV_FILE', 'ZDOTDIR'])
const SEAT_PATH_FILE =
  /\/codex-homes\/[^/]+\/zdotdir\/(\.zshenv|\.zprofile|\.zshrc|\.zlogin|claude-env\.zsh|path-filter\.zsh|bin\/git)$/

/**
 * On macOS raspd gives every Claude and Codex seat the shell startup files that
 * put the git guard on PATH. Bun wrote them only to hide commands. Drops what
 * raspd added from replies or a stage tree; operations.ts checks the guard works.
 */
export function dropSeatPathAdditions(bun: Map<string, unknown>, raspd: Map<string, unknown>) {
  const lists = new Map<string, unknown[]>()
  for (const [path, value] of raspd) {
    const list = path.match(/^(.*\.(?:lockedEnvKeys|value\.value))\[\d+\]$/)?.[1]
    if (list !== undefined) lists.set(list, [...(lists.get(list) ?? []), value])
    else if (
      !bun.has(path) &&
      (/\.lockedEnv\.(CLAUDE_ENV_FILE|ZDOTDIR)$/.test(path) || SEAT_PATH_FILE.test(path))
    )
      raspd.delete(path)
  }
  // Key lists are sorted, so an added name moves the ones after it.
  for (const [list, values] of lists) {
    const known = new Set(values.map((_, i) => bun.get(`${list}[${i}]`)))
    const kept = values.filter((value) => !SEAT_PATH_ENV.has(value) || known.has(value))
    if (kept.length === values.length) continue
    for (const i of values.keys()) raspd.delete(`${list}[${i}]`)
    for (const [i, value] of kept.entries()) raspd.set(`${list}[${i}]`, value)
  }
}
