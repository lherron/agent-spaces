import type { TmuxPaneInputSelector, TmuxPaneInputSnapshot } from '../../runtime/tmux'

const PROMPT_LINE = /^>(?: |$)/u
const INPUT_DIVIDER = /^─{10,}$/u

function inAntigravityInputBox(snapshot: TmuxPaneInputSnapshot): boolean {
  const current = snapshot.line.trimEnd()
  if (PROMPT_LINE.test(current)) return true
  const lines = snapshot.lines
  if (lines === undefined) return false
  // A multi-line draft places the cursor on an indented continuation row inside
  // agy's bordered input box (`───`, `> line 1`, `  line 2`, `───`).
  if (current !== '' && !current.startsWith('  ')) return false
  for (let y = snapshot.cursorY - 1; y >= 0; y--) {
    const row = (lines[y] ?? '').trimEnd()
    if (PROMPT_LINE.test(row)) {
      return y > 0 && INPUT_DIVIDER.test((lines[y - 1] ?? '').trimEnd())
    }
    if (row !== '' && !row.startsWith('  ')) return false
  }
  return false
}

export const selectAntigravityInput: TmuxPaneInputSelector = (snapshot) => {
  const line = snapshot.line.trimEnd()
  const prompt = inAntigravityInputBox(snapshot)
  const modeHint = snapshot.styledLine.includes('\x1b[38;5;8m') && line.startsWith('> Auto mode:')
  return {
    prompt,
    empty: PROMPT_LINE.test(line) && snapshot.cursorX === 2 && (line === '>' || modeHint),
    fingerprint: JSON.stringify([line, snapshot.cursorX, snapshot.cursorY]),
  }
}
