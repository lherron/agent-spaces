import type { TmuxPaneInputSelector, TmuxPaneInputSnapshot } from '../../runtime/tmux'

const PROMPT_LINE = /^>(?: |$)/u
const INPUT_DIVIDER = /^─{10,}$/u

function isContinuationRow(row: string): boolean {
  return row === '' || row.startsWith('  ')
}

function hasBottomDivider(lines: readonly string[], cursorY: number): boolean {
  for (let y = cursorY + 1; y < lines.length; y++) {
    const row = (lines[y] ?? '').trimEnd()
    if (INPUT_DIVIDER.test(row)) return true
    if (!isContinuationRow(row)) return false
  }
  return false
}

function inAntigravityInputBox(snapshot: TmuxPaneInputSnapshot): boolean {
  // Modal panels (/model, /usage) hide the terminal cursor; never treat a menu
  // row or transient repaint as an active input box.
  if (snapshot.cursorVisible === false) return false
  const current = snapshot.line.trimEnd()
  if (PROMPT_LINE.test(current)) return true
  const lines = snapshot.lines
  if (lines === undefined || !isContinuationRow(current)) return false
  // A multi-line or wrapped draft places the cursor on an indented continuation
  // row inside agy's bordered input box (`───`, `> line 1`, `  line 2`, `───`).
  if (!hasBottomDivider(lines, snapshot.cursorY)) return false
  for (let y = snapshot.cursorY - 1; y >= 0; y--) {
    const row = (lines[y] ?? '').trimEnd()
    if (PROMPT_LINE.test(row)) {
      return y > 0 && INPUT_DIVIDER.test((lines[y - 1] ?? '').trimEnd())
    }
    if (!isContinuationRow(row)) return false
  }
  return false
}

export const selectAntigravityInput: TmuxPaneInputSelector = (snapshot) => {
  const line = snapshot.line.trimEnd()
  const prompt = inAntigravityInputBox(snapshot)
  const modeHint = snapshot.styledLine.includes('\x1b[38;5;8m') && line.startsWith('> Auto mode:')
  return {
    prompt,
    empty: prompt && PROMPT_LINE.test(line) && snapshot.cursorX === 2 && (line === '>' || modeHint),
    fingerprint: JSON.stringify([line, snapshot.cursorX, snapshot.cursorY]),
  }
}
