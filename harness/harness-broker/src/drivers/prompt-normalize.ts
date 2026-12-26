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

export type TextSpan = readonly [start: number, end: number]

export type EmbeddedSpanFinder = (haystack: string, needle: string) => TextSpan[]

export type EmbeddedPromptMatch<T> = {
  /** Matched pending items ordered by where their body appears in the prompt. */
  matched: T[]
  /** Ambiguous pending items that could not be attributed unambiguously. */
  ambiguous: T[]
}

export function findSubstringSpans(haystack: string, needle: string): TextSpan[] {
  const spans: TextSpan[] = []
  if (needle.length === 0) return spans
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return spans
    spans.push([at, at + needle.length])
    from = at + 1
  }
}

function spansOverlap(left: TextSpan, right: TextSpan): boolean {
  return left[0] < right[1] && right[0] < left[1]
}

function selectDisjointSpans(spans: readonly TextSpan[], used: readonly TextSpan[]): TextSpan[] {
  const selected: TextSpan[] = []
  for (const span of spans) {
    if (used.some((taken) => spansOverlap(span, taken))) continue
    if (selected.some((taken) => spansOverlap(span, taken))) continue
    selected.push(span)
  }
  return selected
}

/**
 * Attribute every pending broker body that appears disjointly inside a prompt.
 *
 * Longer bodies claim their text spans first so a shorter pending body that
 * only happens to be a substring of a longer matched body (`DELIVERY` inside
 * `BROKER DELIVERY`) is never credited twice. Identical pending bodies are
 * credited when the prompt holds at least as many disjoint copies as pending
 * items (or in provider-queue FIFO order when evidenced); otherwise they stay
 * ambiguous and their spans are reserved so shorter substrings inside them
 * cannot steal them.
 */
export function matchEmbeddedPrompts<T>(options: {
  haystack: string
  items: readonly T[]
  normalizedText: (item: T) => string
  findSpans?: EmbeddedSpanFinder | undefined
  isQueueEvidenced?: ((item: T) => boolean) | undefined
}): EmbeddedPromptMatch<T> | undefined {
  const { haystack, items, normalizedText, isQueueEvidenced } = options
  const findSpans = options.findSpans ?? findSubstringSpans
  if (haystack.length === 0 || items.length === 0) return undefined

  const byBody = new Map<string, T[]>()
  for (const item of items) {
    const norm = normalizedText(item)
    if (norm.length === 0) continue
    const group = byBody.get(norm)
    if (group === undefined) byBody.set(norm, [item])
    else group.push(item)
  }

  type BodyGroup = { norm: string; items: T[]; allSpans: TextSpan[] }
  const byLength = new Map<number, BodyGroup[]>()
  for (const [norm, groupItems] of byBody) {
    const allSpans = findSpans(haystack, norm)
    if (allSpans.length === 0) continue
    const tier = byLength.get(norm.length)
    const entry: BodyGroup = { norm, items: groupItems, allSpans }
    if (tier === undefined) byLength.set(norm.length, [entry])
    else tier.push(entry)
  }
  if (byLength.size === 0) return undefined

  const lengths = [...byLength.keys()].sort((left, right) => right - left)
  const used: TextSpan[] = []
  const matchedWithPos: Array<{ item: T; start: number }> = []
  const ambiguous: T[] = []

  for (const length of lengths) {
    const tier = byLength.get(length)
    if (tier === undefined) continue
    const active = tier
      .map((group) => {
        const rawAvail = group.allSpans.filter(
          (span) => !used.some((taken) => spansOverlap(span, taken))
        )
        return {
          ...group,
          rawAvail,
          avail: selectDisjointSpans(rawAvail, used),
        }
      })
      .filter((group) => group.avail.length > 0)
    if (active.length === 0) continue

    const reservedForConflict: TextSpan[] = []
    for (const group of active) {
      let spans = group.avail
      if (active.length > 1) {
        const hasOverlapWithPeer = active.some(
          (peer) =>
            peer !== group &&
            group.avail.some((span) => peer.avail.some((peerSpan) => spansOverlap(span, peerSpan)))
        )
        if (hasOverlapWithPeer) {
          const cleanRaw = group.rawAvail.filter(
            (span) =>
              !active.some(
                (peer) =>
                  peer !== group && peer.rawAvail.some((peerSpan) => spansOverlap(span, peerSpan))
              )
          )
          const clean = selectDisjointSpans(cleanRaw, used)
          if (clean.length >= group.items.length) {
            spans = clean
          } else {
            ambiguous.push(...group.items)
            reservedForConflict.push(...group.avail)
            continue
          }
        }
      }

      if (group.items.length <= spans.length) {
        for (let index = 0; index < group.items.length; index += 1) {
          const item = group.items[index]
          const span = spans[index]
          if (item === undefined || span === undefined) continue
          matchedWithPos.push({ item, start: span[0] })
          used.push(span)
        }
      } else {
        const evidenced = isQueueEvidenced ? group.items.filter(isQueueEvidenced) : []
        const take = Math.min(spans.length, evidenced.length)
        const takenSet = new Set<T>()
        for (let index = 0; index < take; index += 1) {
          const item = evidenced[index]
          const span = spans[index]
          if (item === undefined || span === undefined) continue
          takenSet.add(item)
          matchedWithPos.push({ item, start: span[0] })
          used.push(span)
        }
        const remainingCopies = spans.length - take
        if (remainingCopies > 0) {
          for (const item of group.items) {
            if (!takenSet.has(item)) ambiguous.push(item)
          }
          used.push(...spans.slice(take))
        }
      }
    }
    if (reservedForConflict.length > 0) used.push(...reservedForConflict)
  }

  if (matchedWithPos.length === 0 && ambiguous.length === 0) return undefined
  matchedWithPos.sort((left, right) => left.start - right.start)
  return {
    matched: matchedWithPos.map((entry) => entry.item),
    ambiguous,
  }
}

// Short embedded deliveries (e.g. "hi", "ok") require non-word boundaries so
// ordinary words ("which", "thinking", "sushi") never falsely settle them.
const MIN_UNBOUNDED_SUBSTRING_LEN = 12
const WORD_CHAR = /[\p{L}\p{N}_]/u

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch)
}

export function findBoundedSubstringSpans(haystack: string, needle: string): TextSpan[] {
  const spans = findSubstringSpans(haystack, needle)
  if (needle.length >= MIN_UNBOUNDED_SUBSTRING_LEN) return spans
  return spans.filter(([at, end]) => {
    const before = at > 0 ? haystack[at - 1] : undefined
    const after = end < haystack.length ? haystack[end] : undefined
    const leftOk = !isWordChar(before) || !isWordChar(needle[0])
    const rightOk = !isWordChar(after) || !isWordChar(needle[needle.length - 1])
    return leftOk && rightOk
  })
}

export type PendingDeliveryAmbiguity = {
  matchKind: 'exact' | 'contains'
  candidateCount: number
}

/**
 * Consume matching pending deliveries for an observed prompt: exact normalized
 * match first, then disjoint embedded spans (with word-boundary guards for
 * short strings). Matched entries are spliced out of `pending`.
 */
export function takeMatchingDeliveries<T extends { normalized: string }>(
  pending: T[],
  prompt: string | undefined,
  onAmbiguous?: (info: PendingDeliveryAmbiguity) => void
): T[] {
  if (prompt === undefined) return []
  const normalized = normalizePastedPrompt(prompt)
  if (normalized.length === 0) return []
  const exact = pending.filter((item) => item.normalized === normalized)
  if (exact.length === 1) {
    const matched = exact[0]
    if (matched === undefined) return []
    const index = pending.indexOf(matched)
    if (index >= 0) pending.splice(index, 1)
    return [matched]
  }
  if (exact.length > 1) {
    onAmbiguous?.({ matchKind: 'exact', candidateCount: exact.length })
    return []
  }
  const embedded = matchEmbeddedPrompts({
    haystack: normalized,
    items: pending,
    normalizedText: (item) => item.normalized,
    findSpans: findBoundedSubstringSpans,
  })
  if (embedded === undefined) return []
  if (embedded.ambiguous.length > 0) {
    onAmbiguous?.({ matchKind: 'contains', candidateCount: embedded.ambiguous.length })
  }
  for (const item of embedded.matched) {
    const index = pending.indexOf(item)
    if (index >= 0) pending.splice(index, 1)
  }
  return embedded.matched
}
