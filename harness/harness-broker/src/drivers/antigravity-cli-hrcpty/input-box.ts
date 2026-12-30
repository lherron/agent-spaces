import { onlyHintAfterPrompt } from '../../runtime/styled-row'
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

// agy opens one of these over the input box after the provider refuses a turn.
// The first choices buy something; its own footer offers esc to close it.
const RECOVERY_MENU_TITLE =
  /^(?:Quota limit reached|Out of AI credits|Upgrade to keep going)(?: |$)/u
const MENU_CLOSE_HINT = /^Keyboard: .*\besc Close$/u

export function isAntigravityRecoveryMenu(snapshot: TmuxPaneInputSnapshot): boolean {
  if (snapshot.cursorVisible !== false) return false
  const lines = (snapshot.lines ?? []).map((line) => line.trimEnd())
  const title = lines.findIndex((line) => RECOVERY_MENU_TITLE.test(line))
  return title !== -1 && lines.slice(title).some((line) => MENU_CLOSE_HINT.test(line))
}

// agy asks the terminal about synchronized output (`ESC[?2026$p`) as it starts.
// On Windows it sometimes reads only the front of the answer, and the rest,
// such as `26;2$y`, lands in the input box as if typed.
const TERMINAL_REPLY_REMNANT = /^> [[?\d;$y]*\$y$/u

export function holdsTerminalReplyRemnant(snapshot: TmuxPaneInputSnapshot): boolean {
  return snapshot.cursorVisible !== false && TERMINAL_REPLY_REMNANT.test(snapshot.line.trimEnd())
}

// agy names its mode in the empty box, in this grey; typed text has no colour.
const HINT_COLOUR = '38;5;8'

export const selectAntigravityInput: TmuxPaneInputSelector = (snapshot) => {
  const line = snapshot.line.trimEnd()
  const prompt = inAntigravityInputBox(snapshot)
  const hint = onlyHintAfterPrompt(
    snapshot.styledLine,
    ({ foreground }) => foreground === HINT_COLOUR
  )
  return {
    prompt,
    empty: prompt && PROMPT_LINE.test(line) && snapshot.cursorX === 2 && (line === '>' || hint),
    fingerprint: JSON.stringify([line, snapshot.cursorX, snapshot.cursorY]),
  }
}
