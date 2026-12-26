import type { InputId, InvocationInput } from 'spaces-harness-broker-protocol'

const MARKER = /\[hrc:input ([^\]\s]+)\]/g

/** Every input id named by an `[hrc:input <id>]` marker in `text`. */
export function inputMarkersIn(text: string): string[] {
  return [...text.matchAll(MARKER)].map((match) => match[1] as string)
}

/**
 * A delivery written through a channel that carries no input id or author of
 * its own: an HRC sender line, the body, then the input marker. The provider's
 * transcript repeats the marker, which is what proves the body landed.
 */
export function markedMessageBody(input: InvocationInput & { inputId: InputId }): string {
  const text = input.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter((part) => part.length > 0)
    .join('\n\n')
  const metadata = input.metadata ?? {}
  const sender = metadata['scopeRef'] ?? metadata['principalRef'] ?? 'unknown'
  const envelope = metadata['envelopeId']
  const senderLine = `[HRC delivery from ${sender}${envelope !== undefined ? `, envelope ${envelope}` : ''}]`
  return `${senderLine}\n${text}\n\n[hrc:input ${input.inputId}]`
}
