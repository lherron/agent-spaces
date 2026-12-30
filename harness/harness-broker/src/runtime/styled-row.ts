/** One run of text and the foreground it is drawn in (`38;5;8`, `38;2;r;g;b`, `31`, or none). */
export type StyledRun = { text: string; foreground: string | undefined; dim: boolean }

const SGR_OR_TEXT = new RegExp(
  `${String.fromCharCode(27)}\\[([0-9;?]*)([A-Za-z])|([^${String.fromCharCode(27)}]+)`,
  'gu'
)

/** Split a styled capture row into runs, keeping only what tells a hint from typed text. */
export function styledRuns(row: string): StyledRun[] {
  const runs: StyledRun[] = []
  let foreground: string | undefined
  let dim = false
  for (const [, params, final, text] of row.matchAll(SGR_OR_TEXT)) {
    if (text !== undefined) {
      runs.push({ text, foreground, dim })
      continue
    }
    if (final !== 'm') continue
    const codes = (params ?? '').split(';')
    for (let i = 0; i < codes.length; i += 1) {
      const code = Number(codes[i])
      if (code === 0) {
        foreground = undefined
        dim = false
      } else if (code === 2) dim = true
      else if (code === 22) dim = false
      else if (code === 39) foreground = undefined
      else if (code === 38 || code === 48) {
        const length = codes[i + 1] === '2' ? 5 : 3
        if (code === 38) foreground = codes.slice(i, i + length).join(';')
        i += length - 1
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) foreground = String(code)
    }
  }
  return runs
}

/** Whether everything visible after the prompt marker satisfies `isHint`; false for a bare prompt. */
export function onlyHintAfterPrompt(row: string, isHint: (run: StyledRun) => boolean): boolean {
  let skip = 1
  let sawHint = false
  for (const run of styledRuns(row)) {
    const text = run.text.slice(skip)
    skip = Math.max(0, skip - run.text.length)
    if (text.trim() === '') continue
    if (!isHint(run)) return false
    sawHint = true
  }
  return sawHint
}
