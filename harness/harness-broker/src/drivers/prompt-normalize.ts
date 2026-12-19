/**
 * Normalize text the same way bracketed paste and terminal input boxes
 * (Claude Code, Antigravity) do: strip paste brackets, turn CR/CRLF into LF,
 * expand tabs to four spaces, and trim outer whitespace. Used only for
 * delivery attribution — observed prompt text emitted in `turn.started` and
 * `user.message` stays verbatim.
 */
export function normalizePastedPrompt(text: string): string {
  return text
    .replaceAll('\x1b[200~', '')
    .replaceAll('\x1b[201~', '')
    .replace(/\r\n?/g, '\n')
    .replaceAll('\t', '    ')
    .trim()
}
