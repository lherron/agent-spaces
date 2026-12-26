import type { TmuxPaneInputSelector } from '../../runtime/tmux'

const RULE = /^─{10,}/u
const TITLED_RULE = /^── /u
const PROMPT_LINE = /^❯(?: |$)/u

function isContinuationRow(row: string): boolean {
  return row === '' || row.startsWith('  ')
}

/**
 * Input-box selector for Muse Code's TUI (spec §6.2).
 *
 * The composer sits between two horizontal rules, the first row starting with
 * `❯` and any wrapped/multi-line continuation rows blank or indented by two
 * spaces, with the terminal cursor visible on one of them. The upper rule may
 * carry a title (`── Voice input …`) and background commands may follow the
 * lower rule. The box is empty when the cursor sits at column 2 of the `❯` row
 * and the remainder of that row is blank or a dim placeholder hint.
 */
export const selectMuseInput: TmuxPaneInputSelector = (snapshot) => {
  const row = snapshot.line.trimEnd()
  const lines = snapshot.lines ?? []
  let top = -1
  if (snapshot.cursorVisible !== false) {
    for (let y = snapshot.cursorY; y >= 0; y -= 1) {
      const candidate = (lines[y] ?? '').trimEnd()
      if (PROMPT_LINE.test(candidate)) {
        top = y
        break
      }
      if (!isContinuationRow(candidate)) break
    }
  }
  let prompt = false
  if (top > 0) {
    const upper = lines[top - 1] ?? ''
    if (RULE.test(upper) || TITLED_RULE.test(upper)) {
      for (let y = snapshot.cursorY + 1; y < lines.length; y += 1) {
        const candidate = (lines[y] ?? '').trimEnd()
        if (RULE.test(candidate)) {
          prompt = true
          break
        }
        if (!isContinuationRow(candidate)) break
      }
    }
  }
  const empty =
    prompt &&
    top === snapshot.cursorY &&
    snapshot.cursorX === 2 &&
    (row === '❯' || snapshot.styledLine.includes('\x1b[2m') || /Tab queues|esc|to /.test(row))
  return {
    prompt,
    empty,
    fingerprint: JSON.stringify([row, snapshot.cursorX, snapshot.cursorY]),
  }
}
