import type { InputId, TurnId } from 'spaces-harness-broker-protocol'
import { matchEmbeddedPrompts, normalizePastedPrompt } from '../prompt-normalize'
import type {
  ClaudeAttributionAction,
  ClaudeTranscriptQueueOperation,
  SubmissionActionBase,
} from './turn-attribution'

/**
 * What an image-only message says: Claude's hook and queue rows carry an empty
 * string for it, so every source is read as this one body.
 */
export const CLAUDE_IMAGE_ONLY_TEXT = '[Image]'

export type PendingSubmission = {
  submissionId: string
  content: string
  /**
   * Claude queued this without naming its text. It writes a content-less
   * enqueue for a message it holds as content blocks (remote control, images);
   * the text arrives on a later remove, prompt hook or user row.
   */
  bodyUnknown: boolean
  allocatedTurnId?: TurnId | undefined
  inputId?: InputId | undefined
  /** Additional broker submissions joined into this single Claude prompt or queue entry. */
  coSubmissions: SubmissionActionBase[]
  sawEnqueue: boolean
  sawPromptHook: boolean
  drainPending: boolean
  drainWarned: boolean
  drainOperation?: unknown
  removePending: boolean
  removeWarned: boolean
  removeOperation?: unknown
}

type PromptCandidatesResult =
  | {
      matched: PendingSubmission[]
      ambiguous: PendingSubmission[]
      matchKind: 'exact' | 'contains'
    }
  | undefined

export const warning = (message: string, raw: unknown): ClaudeAttributionAction => ({
  kind: 'warning',
  message,
  raw,
})

export function createSubmissionQueue(invocationId: string) {
  const pending: PendingSubmission[] = []
  let submissionCounter = 0
  /** Absorbed on the attachment alone; Claude's own `remove` row is still to come. */
  const absorbedBeforeRemove: string[] = []

  const nextHumanSubmissionId = (): string => {
    submissionCounter += 1
    return `human_submission_${invocationId}_${submissionCounter}`
  }

  const createPending = (
    content: string,
    init: Partial<
      Pick<
        PendingSubmission,
        'bodyUnknown' | 'allocatedTurnId' | 'inputId' | 'sawEnqueue' | 'sawPromptHook'
      >
    > & {
      submissionId?: string | undefined
    } = {}
  ): PendingSubmission => {
    const item: PendingSubmission = {
      submissionId: init.submissionId ?? nextHumanSubmissionId(),
      content,
      bodyUnknown: init.bodyUnknown ?? false,
      ...(init.allocatedTurnId !== undefined ? { allocatedTurnId: init.allocatedTurnId } : {}),
      ...(init.inputId !== undefined ? { inputId: init.inputId } : {}),
      coSubmissions: [],
      sawEnqueue: init.sawEnqueue ?? false,
      sawPromptHook: init.sawPromptHook ?? false,
      drainPending: false,
      drainWarned: false,
      removePending: false,
      removeWarned: false,
    }
    pending.push(item)
    return item
  }

  const base = (item: PendingSubmission): SubmissionActionBase => ({
    submissionId: item.submissionId,
    content: item.content,
    ...(item.inputId !== undefined ? { inputId: item.inputId } : {}),
  })

  const drop = (item: PendingSubmission): void => {
    const index = pending.indexOf(item)
    if (index >= 0) pending.splice(index, 1)
  }

  const removeByIdentity = (matches: (item: SubmissionActionBase) => boolean): void => {
    const primary = pending.find(matches)
    if (primary !== undefined) {
      drop(primary)
      return
    }
    for (const item of pending) {
      const index = item.coSubmissions.findIndex(matches)
      if (index >= 0) {
        item.coSubmissions.splice(index, 1)
        return
      }
    }
  }

  const enqueueBodyless = (): void => {
    createPending('', { sawEnqueue: true, bodyUnknown: true })
  }

  const firstBodyless = (): PendingSubmission | undefined =>
    pending.find((item) => item.bodyUnknown && !item.drainPending && !item.removePending)

  const settleOutstandingRemovals = (raw: unknown): ClaudeAttributionAction[] => {
    const actions: ClaudeAttributionAction[] = []
    for (const item of pending) {
      if (!item.removePending || item.removeWarned) continue
      item.removeWarned = true
      actions.push(
        warning(
          'Claude queue remove reached a disposition boundary without queued_command evidence',
          item.removeOperation ?? raw
        )
      )
    }
    return actions
  }

  const takeCoSubmissions = (primary: PendingSubmission, rest: PendingSubmission[]) => {
    const coSubmissions = [...primary.coSubmissions]
    for (const extra of rest) {
      drop(extra)
      coSubmissions.push(base(extra), ...extra.coSubmissions)
    }
    return coSubmissions
  }

  const absorbMany = (
    items: PendingSubmission[],
    turnId: TurnId,
    observedContent: string,
    useObservedContent = false
  ): ClaudeAttributionAction[] => {
    const [primary, ...rest] = items
    if (primary === undefined) return []
    drop(primary)
    return withCoSubmissions(
      {
        kind: 'absorbed',
        ...base(primary),
        ...(useObservedContent || holdsMoreThan(observedContent, primary.content)
          ? { content: observedContent }
          : {}),
        turnId,
      },
      takeCoSubmissions(primary, rest)
    )
  }

  const withCoSubmissions = (
    action: Extract<ClaudeAttributionAction, { kind: 'executed' | 'absorbed' }>,
    coSubmissions: SubmissionActionBase[]
  ): ClaudeAttributionAction[] => {
    const actions: ClaudeAttributionAction[] = [action]
    for (const co of coSubmissions) {
      actions.push({
        kind: 'absorbed',
        ...co,
        turnId: action.turnId,
        mintsConversation: false,
      })
    }
    return actions
  }

  const cancelItem = (
    item: PendingSubmission,
    reason: 'recalled' | 'teardown'
  ): ClaudeAttributionAction[] => {
    drop(item)
    return [
      { kind: 'cancelled', ...base(item), reason },
      ...item.coSubmissions.map((co) => ({ kind: 'cancelled' as const, ...co, reason })),
    ]
  }

  const coalescePending = (
    items: PendingSubmission[],
    joinedContent: string
  ): PendingSubmission => {
    const primary = items[0] as PendingSubmission
    if (items.length <= 1) return primary
    for (const other of items.slice(1)) {
      drop(other)
      primary.coSubmissions.push(base(other), ...other.coSubmissions)
      if (other.sawPromptHook) primary.sawPromptHook = true
      if (other.sawEnqueue) primary.sawEnqueue = true
      if (other.drainPending) primary.drainPending = true
      if (other.removePending) primary.removePending = true
    }
    primary.content = joinedContent
    return primary
  }

  /**
   * Resolve which pending submission(s) a native body belongs to.
   *
   * Identity and provider-queue ORDER are the only tiebreakers (T-08204 rev 3).
   * Elapsed time is not evidence: an input can sit in Claude's queue for
   * minutes (207.9s observed on inv-d604db0e) and still execute, so neither the
   * oldest nor the newest candidate may be guessed. When a prompt holds
   * several disjoint pending broker bodies, each one is matched once; when
   * several identical pending bodies compete for fewer copies in the prompt
   * without provider queue ordering, the honest result is `ambiguous`.
   */
  const promptCandidates = (
    content: string,
    eligible: (item: PendingSubmission) => boolean
  ): PromptCandidatesResult => {
    // Positive Claude queue evidence fixes FIFO identity among identical
    // bodies. That is the provider's own ordering, not a broker inference.
    const queueEvidenced = (item: PendingSubmission): boolean =>
      item.sawEnqueue || item.drainPending || item.removePending

    const exactMatches = pending.filter(
      (item) => eligible(item) && !item.bodyUnknown && samePromptText(item.content, content)
    )
    if (exactMatches.length > 0) {
      const first = exactMatches.find(queueEvidenced)
      if (first !== undefined) return { matched: [first], ambiguous: [], matchKind: 'exact' }
      return exactMatches.length === 1
        ? { matched: exactMatches, ambiguous: [], matchKind: 'exact' }
        : { matched: [], ambiguous: exactMatches, matchKind: 'exact' }
    }

    // Substring attribution is deliberately broker-only. Human/local queue
    // entries have no inputId, so fuzzy matching those would turn arbitrary
    // operator prose into a broker disposition.
    const brokerEligible = pending.filter(
      (item) => eligible(item) && !item.bodyUnknown && item.inputId !== undefined
    )
    const embedded = matchEmbeddedPrompts({
      haystack: normalizePastedPrompt(content),
      items: brokerEligible,
      normalizedText: (item) => normalizePastedPrompt(item.content),
      isQueueEvidenced: queueEvidenced,
    })
    return embedded === undefined ? undefined : { ...embedded, matchKind: 'contains' }
  }

  /**
   * Resolve the pending submission(s) a Claude queue row (enqueue, remove,
   * queued_command) refers to. An exact body keeps its FIFO-first identity;
   * otherwise broker bodies embedded in the row match through
   * {@link promptCandidates}. Claude wraps a multi-line paste in
   * `<pasted_content id="N">` on every native surface, so the queue rows of a
   * pasted broker steer never equal the tracked body; an exact-only lookup
   * minted a phantom human submission that later out-ranked the steer.
   */
  const queueRowCandidates = (
    content: string,
    eligible: (item: PendingSubmission) => boolean,
    actions: ClaudeAttributionAction[],
    raw: unknown
  ): { matched: PendingSubmission[]; ambiguous: boolean } => {
    const exact = pending.find(
      (item) => eligible(item) && !item.bodyUnknown && samePromptText(item.content, content)
    )
    if (exact !== undefined) return { matched: [exact], ambiguous: false }
    return takeCandidates(promptCandidates(content, eligible), actions, raw)
  }

  /**
   * Give a content-less queue entry the text a later row named. When the
   * broker or the prompt hook already tracks that text, the two are one
   * submission: the tracked one keeps its identity and takes the queue evidence.
   */
  const nameBodyless = (bodyless: PendingSubmission, content: string): PendingSubmission => {
    const tracked = promptCandidates(
      content,
      (item) => !item.bodyUnknown && !item.sawEnqueue && !item.drainPending && !item.removePending
    )
    if (tracked === undefined || tracked.matched.length === 0 || tracked.ambiguous.length > 0) {
      bodyless.content = content
      bodyless.bodyUnknown = false
      return bodyless
    }
    const item = coalescePending(tracked.matched, content)
    item.sawEnqueue = true
    item.drainPending = bodyless.drainPending
    item.drainOperation = bodyless.drainOperation
    drop(item)
    pending.splice(pending.indexOf(bodyless), 1, item)
    return item
  }

  /**
   * Consume candidates, turning unresolved ambiguity into a diagnostic.
   * Ambiguous candidates stay pending so a later named start, queue operation,
   * recall or teardown can still settle them truthfully.
   */
  const takeCandidates = (
    result: PromptCandidatesResult,
    actions: ClaudeAttributionAction[],
    raw: unknown
  ): { matched: PendingSubmission[]; ambiguous: boolean } => {
    if (result === undefined) {
      return { matched: [], ambiguous: false }
    }
    if (result.ambiguous.length > 0) {
      actions.push(
        warning('Claude native body matches multiple pending submissions; attribution unresolved', {
          kind: 'claude.ambiguous-submission-attribution',
          matchKind: result.matchKind,
          candidateSubmissionIds: result.ambiguous.map((item) => item.submissionId),
          observed: raw,
        })
      )
    }
    return {
      matched: result.matched,
      ambiguous: result.ambiguous.length > 0,
    }
  }

  const observeQueueOperation = (
    operation: ClaudeTranscriptQueueOperation
  ): ClaudeAttributionAction[] => {
    const op = operation.operation
    if (op === 'enqueue') {
      if (operation.content === undefined) {
        enqueueBodyless()
        return []
      }
      const content = queueRowText(operation)
      if (content === undefined) {
        return [warning('Unclassifiable Claude queue enqueue', operation)]
      }
      const actions: ClaudeAttributionAction[] = []
      const taken = queueRowCandidates(content, (item) => !item.sawEnqueue, actions, operation)
      if (taken.matched.length > 0) {
        const item = coalescePending(taken.matched, content)
        item.sawEnqueue = true
      } else if (actions.length === 0) {
        createPending(content, { sawEnqueue: true })
      }
      return actions
    }

    if (op === 'remove') {
      const content = queueRowText(operation)
      const actions: ClaudeAttributionAction[] = []
      const taken =
        content === undefined
          ? { matched: [] as PendingSubmission[], ambiguous: false }
          : queueRowCandidates(
              content,
              (candidate) => !candidate.drainPending && !candidate.removePending,
              actions,
              operation
            )
      const matched =
        taken.matched.length > 0 && content !== undefined
          ? coalescePending(taken.matched, content)
          : undefined
      const bodyless = firstBodyless()
      // Claude removes only what it queued, so a match without an enqueue of
      // its own was queued by the content-less one.
      const item =
        content !== undefined &&
        actions.length === 0 &&
        bodyless !== undefined &&
        matched?.sawEnqueue !== true
          ? nameBodyless(bodyless, content)
          : matched
      if (item === undefined) {
        const absorbed =
          content === undefined
            ? -1
            : absorbedBeforeRemove.findIndex((entry) => samePromptText(entry, content))
        if (absorbed >= 0) {
          absorbedBeforeRemove.splice(absorbed, 1)
          return actions
        }
        return actions.length > 0 ? actions : [warning('Unmatched Claude queue remove', operation)]
      }
      item.removePending = true
      item.removeWarned = false
      item.removeOperation = operation
      return actions
    }

    if (op === 'dequeue') {
      // Claude dequeues what it queued: a broker submission it has not named
      // in its queue yet must not be taken for the one leaving it.
      const waiting = pending.filter(
        (candidate) => !candidate.drainPending && !candidate.removePending
      )
      const item = waiting.find((candidate) => candidate.sawEnqueue) ?? waiting[0]
      if (item === undefined) {
        return [warning('Unmatched Claude queue dequeue', operation)]
      }
      item.drainPending = true
      item.drainWarned = false
      item.drainOperation = operation
      return []
    }

    if (op === 'popAll') {
      const content = typeof operation.content === 'string' ? operation.content : undefined
      const matches =
        content === undefined
          ? []
          : pending.filter(
              (item) =>
                !item.drainPending &&
                (samePromptText(item.content, content) || containsPromptText(content, item.content))
            )
      const actions: ClaudeAttributionAction[] = []
      for (const item of matches) {
        actions.push(...cancelItem(item, 'recalled'))
      }
      actions.push(...settleOutstandingRemovals(operation))
      if (matches.length === 0 && actions.length === 0) {
        actions.push(warning('Unmatched Claude queue popAll', operation))
      }
      return actions
    }

    return [warning(`Unknown Claude queue operation: ${op}`, operation)]
  }

  const matchAttachment = (
    prompt: string,
    raw: unknown,
    actions: ClaudeAttributionAction[],
    active: boolean
  ) => {
    let matched = queueRowCandidates(
      prompt,
      (candidate) => candidate.removePending,
      actions,
      raw
    ).matched
    if (matched.length === 0 && actions.length === 0 && active) {
      // The attachment is itself the absorption; its `remove` row can trail it.
      const bodyless = firstBodyless()
      const early =
        pending.find(
          (candidate) =>
            !candidate.bodyUnknown &&
            candidate.sawEnqueue &&
            samePromptText(candidate.content, prompt)
        ) ?? (bodyless === undefined ? undefined : nameBodyless(bodyless, prompt))
      if (early !== undefined) {
        matched = [early]
        absorbedBeforeRemove.push(prompt)
        if (absorbedBeforeRemove.length > 64) absorbedBeforeRemove.shift()
      }
    }
    return matched
  }

  return {
    get pendingCount(): number {
      return pending.reduce((sum, item) => sum + 1 + item.coSubmissions.length, 0)
    },

    get harnessLocalQueueDepth(): number {
      return pending.filter((item) => item.sawEnqueue && !item.drainPending && !item.removePending)
        .length
    },

    createPending,
    drop,
    removeByIdentity,
    enqueueBodyless,
    settleOutstandingRemovals,
    absorbMany,
    takeCoSubmissions,
    execute(
      item: PendingSubmission,
      coSubmissions: SubmissionActionBase[],
      turnId: TurnId,
      observedContent: string,
      mintsConversation: boolean
    ) {
      drop(item)
      return withCoSubmissions(
        {
          kind: 'executed',
          ...base(item),
          content: observedContent,
          turnId,
          ...(item.coSubmissions.length > 0 || !samePromptText(observedContent, item.content)
            ? { absorbedIntoHumanPrompt: true as const }
            : {}),
          // Defer the conversation fact to the echo row ONLY when an echo was
          // armed; otherwise this action is the only carrier there will be.
          mintsConversation,
        },
        coSubmissions
      )
    },
    coalescePending,
    nameBodyless,
    observeQueueOperation,
    matchAttachment,
    firstUnnamed: () => pending.find((item) => item.bodyUnknown),
    onlySubmission: () => (pending.length === 1 ? pending[0] : undefined),
    nextDrain(content: string) {
      const draining = pending.filter((item) => item.drainPending)
      return (
        draining.find((item) => !item.bodyUnknown && samePromptText(item.content, content)) ??
        draining[0]
      )
    },
    match(
      content: string,
      eligible: (item: PendingSubmission) => boolean,
      actions: ClaudeAttributionAction[],
      raw: unknown
    ) {
      return takeCandidates(promptCandidates(content, eligible), actions, raw)
    },
    teardown() {
      const actions: ClaudeAttributionAction[] = []
      for (const item of [...pending]) {
        if (item.drainPending && item.drainWarned) {
          drop(item)
          continue
        }
        actions.push(...cancelItem(item, 'teardown'))
      }
      return actions
    },
  }
}

/** The text a queue row names; undefined when it carries none. */
function queueRowText(operation: ClaudeTranscriptQueueOperation): string | undefined {
  if (typeof operation.content !== 'string') return undefined
  return operation.content === '' ? CLAUDE_IMAGE_ONLY_TEXT : operation.content
}

export function samePromptText(left: string, right: string): boolean {
  if (left === right) return true
  const normalizedLeft = normalizePastedPrompt(left)
  return normalizedLeft.length > 0 && normalizedLeft === normalizePastedPrompt(right)
}

function containsPromptText(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false
  if (haystack.includes(needle)) return true
  const normalizedNeedle = normalizePastedPrompt(needle)
  return normalizedNeedle.length > 0 && normalizePastedPrompt(haystack).includes(normalizedNeedle)
}

/**
 * Whether a prompt holds words beyond the broker's own body. A delivery that
 * lands while someone is typing reaches Claude joined to their draft; the paste
 * wrapper and image markers are Claude's, not theirs.
 */
function holdsMoreThan(prompt: string, body: string): boolean {
  const normalizedPrompt = normalizePastedPrompt(prompt)
  const normalizedBody = normalizePastedPrompt(body)
  return (
    (normalizedBody.length > 0 ? normalizedPrompt.replace(normalizedBody, '') : normalizedPrompt)
      .replace(/<\/?pasted_content[^>]*>|\[Image #\d+\]/g, '')
      .trim().length > 0
  )
}
