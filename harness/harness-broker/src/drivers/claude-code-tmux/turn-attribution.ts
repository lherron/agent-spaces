import type { InputId, TurnId } from 'spaces-harness-broker-protocol'
import { matchEmbeddedPrompts, normalizePastedPrompt } from '../prompt-normalize'

/**
 * What an image-only message says: Claude's hook and queue rows carry an empty
 * string for it, so every source is read as this one body.
 */
export const CLAUDE_IMAGE_ONLY_TEXT = '[Image]'

type PendingSubmission = {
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

type SubmissionActionBase = {
  submissionId: string
  content: string
  inputId?: InputId | undefined
}

export type ClaudeAttributionAction =
  | (SubmissionActionBase & {
      kind: 'absorbed'
      turnId: TurnId
      /**
       * False when this submission was merged inside a prompt whose
       * `user.message` is already minted by the primary submission.
       */
      mintsConversation?: boolean | undefined
    })
  | (SubmissionActionBase & {
      kind: 'executed'
      turnId: TurnId
      /** The broker text was only a substring of the submitted human prompt. */
      absorbedIntoHumanPrompt?: true | undefined
      /**
       * Whether this action is also the CONVERSATION fact for the prompt.
       *
       * `conversation` is transcript-primary (T-07873 scope A), so an execute
       * decided by the `UserPromptSubmit` HOOK deliberately does not mint
       * `user.message`: it arms the echo instead, and the prompt's own `user`
       * row mints it as a `prompt-echo`. An execute decided by a transcript row
       * IS the record, so it mints directly.
       */
      mintsConversation: boolean
    })
  /**
   * The plain `user` row that echoes a prompt already disposed by the
   * `UserPromptSubmit` hook. It carries no submission disposition — that was
   * minted on the hook record (the documented idle-path exception) — but it IS
   * the transcript record for the prompt text.
   */
  | { kind: 'prompt-echo'; content: string; turnId: TurnId }
  /**
   * A human message whose submission could not be attributed. Its words are
   * still conversation: uncertain attribution never costs the text.
   */
  | { kind: 'recorded'; content: string; turnId?: TurnId | undefined }
  | (SubmissionActionBase & {
      kind: 'cancelled'
      reason: 'recalled' | 'teardown'
    })
  | { kind: 'started'; turnId: TurnId }
  | { kind: 'interrupted'; turnId: TurnId }
  | { kind: 'warning'; message: string; raw: unknown }

export type ClaudeTranscriptQueueOperation = {
  type: 'queue-operation'
  operation: string
  content?: unknown
  [key: string]: unknown
}

type PromptCandidatesResult =
  | {
      matched: PendingSubmission[]
      ambiguous: PendingSubmission[]
      matchKind: 'exact' | 'contains'
      absorbedIntoHumanPrompt: boolean
    }
  | undefined

export interface ClaudeTurnAttribution {
  readonly activeTurnId: TurnId | undefined
  readonly pendingCount: number
  readonly harnessLocalQueueDepth: number
  expectInterrupt(): number
  cancelExpectedInterrupt(expectationId: number): void
  trackBrokerSubmission(input: {
    submissionId?: string | undefined
    content: string
    allocatedTurnId?: TurnId | undefined
    inputId?: InputId | undefined
  }): void
  /** Drop a broker submission whose pane write was rejected before landing. */
  cancelBrokerSubmission(submissionId: string): void
  observeQueueOperation(operation: ClaudeTranscriptQueueOperation): ClaudeAttributionAction[]
  /** `human` is Claude's own origin mark: an unattributed human message is still recorded. */
  observeQueuedCommand(
    prompt: string | undefined,
    raw: unknown,
    human?: boolean
  ): ClaudeAttributionAction[]
  observePlainUser(content: string, raw: unknown, human?: boolean): ClaudeAttributionAction[]
  observeInterrupt(
    raw: unknown,
    context?: { precededByStopHookCancelled?: boolean | undefined }
  ): ClaudeAttributionAction[]
  observePromptHook(content: string | undefined, hintedTurnId?: TurnId): ClaudeAttributionAction[]
  settleOutstandingRemovals(raw: unknown): ClaudeAttributionAction[]
  observeTurnStarted(turnId: TurnId, inputId?: InputId | undefined): void
  observeTurnTerminal(turnId: TurnId): void
  teardown(): ClaudeAttributionAction[]
}

export function createClaudeTurnAttribution(options: {
  invocationId: string
  allocateTurnId: () => string
}): ClaudeTurnAttribution {
  const pending: PendingSubmission[] = []
  let activeTurnId: TurnId | undefined
  /**
   * The `parentUuid` of the `user` row that opened `activeTurnId`, when the
   * transcript carried the field. On an early interrupt (before any assistant
   * message or interrupt marker is written), Claude rewinds its conversation
   * leaf to that same `parentUuid`, so the next turn's `user` row arrives as a
   * sibling sharing it (T-16966).
   */
  let activeTurnParentUuid: { value: string | null } | undefined
  /** Turn opened by a drained queue row; further drained rows before it ends join it. */
  let drainedBatchTurnId: TurnId | undefined
  let submissionCounter = 0
  let interruptExpectationCounter = 0
  const expectedInterrupts: Array<{ id: number; turnId: TurnId | undefined }> = []
  const settledInterruptTargets: TurnId[] = []
  let recentDisposedPrompt: string | undefined
  /** Whether {@link recentDisposedPrompt} was disposed on a HOOK record. */
  let recentDisposedPromptFromHook = false
  /**
   * A late enqueue of the hook-executed prompt was seen; its dequeue is owed.
   * A `bodyless` one only might be: if the prompt's user row arrives before
   * that dequeue, the enqueue was the next message, still waiting in the queue.
   */
  let lateQueueRecord: 'named' | 'bodyless' | undefined
  /** Absorbed on the attachment alone; Claude's own `remove` row is still to come. */
  const absorbedBeforeRemove: string[] = []

  /** The hook executed the active turn's prompt and its `user` row is still owed. */
  const awaitingEcho = (): boolean =>
    recentDisposedPromptFromHook && recentDisposedPrompt !== undefined && activeTurnId !== undefined

  const nextHumanSubmissionId = (): string => {
    submissionCounter += 1
    return `human_submission_${options.invocationId}_${submissionCounter}`
  }

  const createPending = (
    content: string,
    init: Partial<Omit<PendingSubmission, 'submissionId' | 'content'>> & {
      submissionId?: string
    } = {}
  ): PendingSubmission => {
    const item: PendingSubmission = {
      submissionId: init.submissionId ?? nextHumanSubmissionId(),
      content,
      bodyUnknown: init.bodyUnknown ?? false,
      ...(init.allocatedTurnId !== undefined ? { allocatedTurnId: init.allocatedTurnId } : {}),
      ...(init.inputId !== undefined ? { inputId: init.inputId } : {}),
      coSubmissions: init.coSubmissions ?? [],
      sawEnqueue: init.sawEnqueue ?? false,
      sawPromptHook: init.sawPromptHook ?? false,
      drainPending: init.drainPending ?? false,
      drainWarned: init.drainWarned ?? false,
      ...(init.drainOperation !== undefined ? { drainOperation: init.drainOperation } : {}),
      removePending: init.removePending ?? false,
      removeWarned: init.removeWarned ?? false,
      ...(init.removeOperation !== undefined ? { removeOperation: init.removeOperation } : {}),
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

  const queueBodyless = (): void => {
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

  const execute = (
    item: PendingSubmission,
    rememberPromptHook: boolean,
    source: 'hook' | 'transcript',
    observedContent = item.content
  ): ClaudeAttributionAction => {
    const turnId = item.allocatedTurnId ?? (options.allocateTurnId() as TurnId)
    drop(item)
    activeTurnId = turnId
    activeTurnParentUuid = undefined
    drainedBatchTurnId = undefined
    recentDisposedPrompt = rememberPromptHook ? observedContent : undefined
    recentDisposedPromptFromHook = rememberPromptHook && source === 'hook'
    return {
      kind: 'executed',
      ...base(item),
      content: observedContent,
      turnId,
      ...(item.coSubmissions.length > 0 || !samePromptText(observedContent, item.content)
        ? { absorbedIntoHumanPrompt: true as const }
        : {}),
      // Defer the conversation fact to the echo row ONLY when an echo was
      // armed; otherwise this action is the only carrier there will be.
      mintsConversation: source === 'transcript' || !rememberPromptHook,
    }
  }

  const executeMany = (
    items: PendingSubmission[],
    rememberPromptHook: boolean,
    source: 'hook' | 'transcript',
    observedContent: string
  ): ClaudeAttributionAction[] => {
    const [primary, ...rest] = items
    if (primary === undefined) return []
    const coSubmissions: SubmissionActionBase[] = [...primary.coSubmissions]
    for (const extra of rest) {
      drop(extra)
      coSubmissions.push(base(extra), ...extra.coSubmissions)
    }
    const primaryAction = execute(primary, rememberPromptHook, source, observedContent)
    if (primaryAction.kind !== 'executed') return [primaryAction]
    const actions: ClaudeAttributionAction[] = [primaryAction]
    for (const co of coSubmissions) {
      actions.push({
        kind: 'absorbed',
        ...co,
        turnId: primaryAction.turnId,
        mintsConversation: false,
      })
    }
    return actions
  }

  const absorbMany = (
    items: PendingSubmission[],
    turnId: TurnId,
    observedContent: string,
    useObservedContent = false
  ): ClaudeAttributionAction[] => {
    const [primary, ...rest] = items
    if (primary === undefined) return []
    const coSubmissions: SubmissionActionBase[] = [...primary.coSubmissions]
    drop(primary)
    for (const extra of rest) {
      drop(extra)
      coSubmissions.push(base(extra), ...extra.coSubmissions)
    }
    const actions: ClaudeAttributionAction[] = [
      {
        kind: 'absorbed',
        ...base(primary),
        ...(useObservedContent
          ? { content: observedContent }
          : holdsMoreThan(observedContent, primary.content)
            ? { content: observedContent }
            : {}),
        turnId,
      },
    ]
    for (const co of coSubmissions) {
      actions.push({
        kind: 'absorbed',
        ...co,
        turnId,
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

  const warning = (message: string, raw: unknown): ClaudeAttributionAction => ({
    kind: 'warning',
    message,
    raw,
  })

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
      const evidenced = exactMatches.filter(queueEvidenced)
      const fifoHead = evidenced[0]
      if (fifoHead !== undefined) {
        return {
          matched: [fifoHead],
          ambiguous: [],
          matchKind: 'exact',
          absorbedIntoHumanPrompt: false,
        }
      }
      if (exactMatches.length === 1 && exactMatches[0] !== undefined) {
        return {
          matched: [exactMatches[0]],
          ambiguous: [],
          matchKind: 'exact',
          absorbedIntoHumanPrompt: false,
        }
      }
      return {
        matched: [],
        ambiguous: exactMatches,
        matchKind: 'exact',
        absorbedIntoHumanPrompt: false,
      }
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
    if (embedded === undefined) return undefined
    return {
      matched: embedded.matched,
      ambiguous: embedded.ambiguous,
      matchKind: 'contains',
      absorbedIntoHumanPrompt: true,
    }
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
  ): { matched: PendingSubmission[]; ambiguous: boolean; absorbedIntoHumanPrompt: boolean } => {
    if (result === undefined) {
      return { matched: [], ambiguous: false, absorbedIntoHumanPrompt: false }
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
      absorbedIntoHumanPrompt: result.absorbedIntoHumanPrompt,
    }
  }

  return {
    get activeTurnId(): TurnId | undefined {
      return activeTurnId
    },

    get pendingCount(): number {
      return pending.reduce((sum, item) => sum + 1 + item.coSubmissions.length, 0)
    },

    get harnessLocalQueueDepth(): number {
      return pending.filter((item) => item.sawEnqueue && !item.drainPending && !item.removePending)
        .length
    },

    expectInterrupt(): number {
      interruptExpectationCounter += 1
      expectedInterrupts.push({ id: interruptExpectationCounter, turnId: activeTurnId })
      return interruptExpectationCounter
    },

    cancelExpectedInterrupt(expectationId): void {
      const index = expectedInterrupts.findIndex((expected) => expected.id === expectationId)
      if (index >= 0) expectedInterrupts.splice(index, 1)
    },

    trackBrokerSubmission(input): void {
      createPending(input.content, {
        ...(input.submissionId !== undefined ? { submissionId: input.submissionId } : {}),
        allocatedTurnId: input.allocatedTurnId,
        inputId: input.inputId,
      })
    },

    cancelBrokerSubmission(submissionId): void {
      const item = pending.find((candidate) => candidate.submissionId === submissionId)
      if (item !== undefined) {
        drop(item)
        return
      }
      for (const candidate of pending) {
        const index = candidate.coSubmissions.findIndex((co) => co.submissionId === submissionId)
        if (index >= 0) {
          candidate.coSubmissions.splice(index, 1)
          return
        }
      }
    },

    observeQueueOperation(operation): ClaudeAttributionAction[] {
      const op = operation.operation
      // T-11508: transcript rows are read only when the next hook arrives, so the
      // prompt hook can execute a queued prompt before the broker reads that
      // prompt's own enqueue/dequeue rows. Those rows are a late record of the
      // active turn's prompt, not a new queued input; the user row stays its echo.
      if (awaitingEcho()) {
        if (
          op === 'enqueue' &&
          recentDisposedPrompt !== undefined &&
          typeof operation.content === 'string' &&
          samePromptText(operation.content, recentDisposedPrompt)
        ) {
          lateQueueRecord = 'named'
          return []
        }
        if (op === 'enqueue' && operation.content === undefined && lateQueueRecord === undefined) {
          lateQueueRecord = 'bodyless'
          return []
        }
        if (op === 'dequeue' && lateQueueRecord !== undefined) {
          lateQueueRecord = undefined
          return []
        }
      } else {
        lateQueueRecord = undefined
        recentDisposedPrompt = undefined
      }
      if (op === 'enqueue') {
        if (operation.content === undefined) {
          queueBodyless()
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
          return actions.length > 0
            ? actions
            : [warning('Unmatched Claude queue remove', operation)]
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
                  (samePromptText(item.content, content) ||
                    containsPromptText(content, item.content))
              )
        const actions: ClaudeAttributionAction[] = []
        for (const item of matches) {
          actions.push(...cancelItem(item, 'recalled'))
        }
        actions.push(...settleOutstandingRemovals(operation))
        if (matches.length === 0) {
          if (actions.length === 0) {
            actions.push(warning('Unmatched Claude queue popAll', operation))
          }
          return actions
        }
        return actions
      }

      return [warning(`Unknown Claude queue operation: ${op}`, operation)]
    },

    observeQueuedCommand(prompt, raw, human = false): ClaudeAttributionAction[] {
      if (prompt === undefined || prompt.length === 0) {
        return [warning('Claude queued_command attachment has no prompt', raw)]
      }
      const actions: ClaudeAttributionAction[] = []
      let matched = queueRowCandidates(
        prompt,
        (candidate) => candidate.removePending,
        actions,
        raw
      ).matched
      if (matched.length === 0 && actions.length === 0 && activeTurnId !== undefined) {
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
      const primary = matched[0]
      if (primary === undefined || activeTurnId === undefined) {
        if (actions.length === 0) {
          actions.push(
            warning(
              primary === undefined
                ? 'Unmatched Claude queued_command attachment'
                : 'Claude queued_command attachment has no active turn',
              raw
            )
          )
        }
        // A broker submission stays pending for later native evidence; a human
        // one has none to come, so its words are recorded here and only here.
        if (human && primary?.inputId === undefined) {
          if (primary !== undefined) drop(primary)
          actions.push({ kind: 'recorded', content: prompt, turnId: activeTurnId })
        }
        return actions
      }
      if (!awaitingEcho()) recentDisposedPrompt = prompt
      actions.push(...absorbMany(matched, activeTurnId, prompt))
      return actions
    },

    observePlainUser(content, raw, human = false): ClaudeAttributionAction[] {
      const actions = settleOutstandingRemovals(raw)
      const rowParentUuid = readParentUuid(raw)
      if (recentDisposedPrompt !== undefined && samePromptText(content, recentDisposedPrompt)) {
        const disposedOnHookRecord = recentDisposedPromptFromHook
        recentDisposedPrompt = undefined
        recentDisposedPromptFromHook = false
        if (lateQueueRecord === 'bodyless') queueBodyless()
        lateQueueRecord = undefined
        if (disposedOnHookRecord && activeTurnId !== undefined && rowParentUuid !== undefined) {
          activeTurnParentUuid = rowParentUuid
        }
        // The submission disposition was already minted (on the hook record for
        // the idle path, on the `queued_command` attachment for the absorbed
        // one). Only the idle path still owes a `user.message`, and THIS row is
        // its record.
        if (disposedOnHookRecord && activeTurnId !== undefined) {
          actions.push({ kind: 'prompt-echo', content, turnId: activeTurnId })
        }
        return actions
      }
      recentDisposedPrompt = undefined
      recentDisposedPromptFromHook = false
      // An early interrupt (broker Ctrl-C or console Esc before any assistant
      // output) writes no `[Request interrupted by user]` row and fires no
      // Stop hook. Instead Claude rewinds its transcript leaf back to the
      // aborted prompt's `parentUuid`, so the replacement turn's `user` row
      // arrives as a sibling sharing that exact `parentUuid` (T-16966).
      if (
        activeTurnId !== undefined &&
        activeTurnParentUuid !== undefined &&
        rowParentUuid !== undefined &&
        rowParentUuid.value === activeTurnParentUuid.value
      ) {
        const supersededTurnId = activeTurnId
        const expectedIndex = expectedInterrupts.findIndex(
          (expected) => expected.turnId === supersededTurnId
        )
        if (expectedIndex >= 0) expectedInterrupts.splice(expectedIndex, 1)
        activeTurnId = undefined
        activeTurnParentUuid = undefined
        drainedBatchTurnId = undefined
        actions.push({ kind: 'interrupted', turnId: supersededTurnId })
      }
      const draining = pending.filter((item) => item.drainPending)
      let drained =
        draining.find((item) => !item.bodyUnknown && samePromptText(item.content, content)) ??
        draining[0]
      if (drained?.bodyUnknown === true) {
        drained = nameBodyless(drained, content)
        // Claude can drain several messages into one turn (a resume does): the
        // rows after the first join the turn it opened.
        if (activeTurnId !== undefined) {
          if (!awaitingEcho()) recentDisposedPrompt = content
          actions.push(...absorbMany([drained], activeTurnId, content, true))
          return actions
        }
      }
      if (drained !== undefined) {
        const drainedMatch = takeCandidates(
          promptCandidates(content, (item) => item === drained),
          actions,
          raw
        )
        if (drainedMatch.matched.length === 0) {
          if (!drained.drainWarned) {
            drained.drainWarned = true
            actions.push(
              warning('Claude drained user row does not match FIFO submission', {
                kind: 'claude.dequeue-without-user-row',
                blockedSubmissionId: drained.submissionId,
                dequeue: drained.drainOperation,
                observedUserRow: raw,
              })
            )
          }
          // The dropped item remains blocked-unknown, but it cannot prevent a
          // later evidenced prompt (including the preempting submission) from
          // opening its own truthful turn.
          if (activeTurnId !== undefined) {
            if (human) actions.push({ kind: 'recorded', content, turnId: activeTurnId })
            return actions
          }
        } else if (activeTurnId !== undefined && activeTurnId === drainedBatchTurnId) {
          // Claude can drain multiple separate queued prompts into a single
          // turn (dequeue, dequeue, user, user, single Stop): rows after the
          // first join the turn that the first row opened.
          if (!awaitingEcho()) recentDisposedPrompt = content
          actions.push(...absorbMany([drained], activeTurnId, content, true))
          return actions
        } else {
          const executed = executeMany([drained], true, 'transcript', content)
          if (activeTurnId !== undefined) {
            drainedBatchTurnId = activeTurnId
            activeTurnParentUuid = rowParentUuid
          }
          actions.push(...executed)
          return actions
        }
      }

      if (activeTurnId !== undefined) {
        actions.push(warning('Claude plain user row arrived while a turn is active', raw))
        if (human) actions.push({ kind: 'recorded', content, turnId: activeTurnId })
        return actions
      }

      // An ambiguous body still opens its real turn, but claims no ambiguous
      // broker submission: ambiguous candidates stay pending for later native
      // evidence.
      const taken = takeCandidates(
        promptCandidates(content, (item) => !item.removePending && !item.drainPending),
        actions,
        raw
      )
      if (taken.matched.length > 0) {
        actions.push(...executeMany(taken.matched, true, 'transcript', content))
      } else {
        actions.push(execute(createPending(content), true, 'transcript', content))
      }
      if (activeTurnId !== undefined) activeTurnParentUuid = rowParentUuid
      return actions
    },

    observeInterrupt(raw, context): ClaudeAttributionAction[] {
      recentDisposedPrompt = undefined
      const actions = settleOutstandingRemovals(raw)
      const expected = expectedInterrupts.shift()
      if (expected !== undefined) {
        if (expected.turnId === undefined) return actions
        if (activeTurnId === expected.turnId) {
          activeTurnId = undefined
          activeTurnParentUuid = undefined
          drainedBatchTurnId = undefined
        }
        actions.push({ kind: 'interrupted', turnId: expected.turnId })
        return actions
      }
      if (settledInterruptTargets.shift() !== undefined) return actions
      if (activeTurnId === undefined) {
        if (context?.precededByStopHookCancelled === true) return actions
        actions.push(warning('Claude interrupt row has no active turn', raw))
        return actions
      }
      const interrupted = activeTurnId
      activeTurnId = undefined
      activeTurnParentUuid = undefined
      drainedBatchTurnId = undefined
      actions.push({ kind: 'interrupted', turnId: interrupted })
      return actions
    },

    observePromptHook(prompt, hintedTurnId): ClaudeAttributionAction[] {
      const content = prompt === '' ? CLAUDE_IMAGE_ONLY_TEXT : prompt
      // A second prompt's hook can arrive before the first one's user row. That
      // row is still owed, and it is the only record of the first prompt's text.
      if (!awaitingEcho()) {
        const alreadyDisposed =
          content !== undefined &&
          recentDisposedPrompt !== undefined &&
          samePromptText(content, recentDisposedPrompt)
        recentDisposedPrompt = undefined
        recentDisposedPromptFromHook = false
        if (alreadyDisposed) return []
      }

      const actions: ClaudeAttributionAction[] = []
      const taken =
        content === undefined
          ? { matched: [] as PendingSubmission[], ambiguous: false, absorbedIntoHumanPrompt: false }
          : takeCandidates(
              promptCandidates(content, (item) => !item.sawPromptHook),
              actions,
              { kind: 'claude.prompt-hook', content }
            )
      const bodyless = pending.find((item) => item.bodyUnknown)
      // With no turn active, the prompt Claude just submitted left its queue.
      const matched =
        taken.matched.length === 0 &&
        content !== undefined &&
        activeTurnId === undefined &&
        actions.length === 0 &&
        bodyless !== undefined
          ? [nameBodyless(bodyless, content)]
          : taken.matched

      if (activeTurnId !== undefined) {
        if (matched.length > 0 && content !== undefined) {
          const item = coalescePending(matched, content)
          item.sawPromptHook = true
        } else if (!taken.ambiguous && content !== undefined) {
          createPending(content, { allocatedTurnId: hintedTurnId, sawPromptHook: true })
        }
        return actions
      }

      if (matched.some((item) => item.sawEnqueue)) {
        const item = content !== undefined ? coalescePending(matched, content) : matched[0]
        if (item !== undefined) item.sawPromptHook = true
        return actions
      }

      if (content === undefined) {
        const unambiguous = pending.length === 1 ? pending[0] : undefined
        if (unambiguous !== undefined) {
          unambiguous.sawPromptHook = true
          actions.push(...executeMany([unambiguous], false, 'hook', unambiguous.content))
          return actions
        }
        const turnId = hintedTurnId ?? (options.allocateTurnId() as TurnId)
        activeTurnId = turnId
        activeTurnParentUuid = undefined
        actions.push({ kind: 'started', turnId })
        return actions
      }

      if (matched.length > 0) {
        for (const item of matched) item.sawPromptHook = true
        actions.push(...executeMany(matched, true, 'hook', content))
      } else {
        const item = createPending(content, { allocatedTurnId: hintedTurnId, sawPromptHook: true })
        actions.push(execute(item, true, 'hook', content))
      }
      return actions
    },

    settleOutstandingRemovals(raw): ClaudeAttributionAction[] {
      return settleOutstandingRemovals(raw)
    },

    observeTurnStarted(turnId, inputId): void {
      if (inputId !== undefined) {
        const named = pending.find((item) => item.inputId === inputId)
        if (named !== undefined) {
          drop(named)
        } else {
          for (const candidate of pending) {
            const index = candidate.coSubmissions.findIndex((co) => co.inputId === inputId)
            if (index >= 0) {
              candidate.coSubmissions.splice(index, 1)
              break
            }
          }
        }
      }
      // If an interrupt-target turn completed before its C-c produced a marker,
      // the next turn start proves that marker will not arrive at this boundary.
      settledInterruptTargets.length = 0
      activeTurnId = turnId
      activeTurnParentUuid = undefined
      drainedBatchTurnId = undefined
      recentDisposedPrompt = undefined
    },

    observeTurnTerminal(turnId): void {
      for (let index = expectedInterrupts.length - 1; index >= 0; index -= 1) {
        if (expectedInterrupts[index]?.turnId === turnId) {
          expectedInterrupts.splice(index, 1)
          settledInterruptTargets.push(turnId)
        }
      }
      if (activeTurnId === turnId) {
        activeTurnId = undefined
        activeTurnParentUuid = undefined
        drainedBatchTurnId = undefined
      }
      recentDisposedPrompt = undefined
    },

    teardown(): ClaudeAttributionAction[] {
      const actions: ClaudeAttributionAction[] = []
      for (const item of [...pending]) {
        if (item.drainPending && item.drainWarned) {
          drop(item)
          continue
        }
        actions.push(...cancelItem(item, 'teardown'))
      }
      activeTurnParentUuid = undefined
      drainedBatchTurnId = undefined
      recentDisposedPrompt = undefined
      return actions
    },
  }
}

function readParentUuid(raw: unknown): { value: string | null } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (!('parentUuid' in raw)) return undefined
  const value = (raw as Record<string, unknown>)['parentUuid']
  return typeof value === 'string' || value === null ? { value } : undefined
}

/** The text a queue row names; undefined when it carries none. */
function queueRowText(operation: ClaudeTranscriptQueueOperation): string | undefined {
  if (typeof operation.content !== 'string') return undefined
  return operation.content === '' ? CLAUDE_IMAGE_ONLY_TEXT : operation.content
}

function samePromptText(left: string, right: string): boolean {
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

/**
 * The words of a message Claude stored as a string or as content blocks: its
 * text blocks, without the `<system-reminder>` blocks Claude adds beside what
 * was typed. Undefined for tool results and for content with nothing in it.
 */
export function claudeMessageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.length > 0 ? content : undefined
  if (!Array.isArray(content)) return undefined
  const blocks = content.filter(
    (block): block is Record<string, unknown> => block !== null && typeof block === 'object'
  )
  if (blocks.some((block) => block['type'] === 'tool_result')) return undefined
  const texts = blocks
    .filter((block) => block['type'] === 'text' && typeof block['text'] === 'string')
    .map((block) => block['text'] as string)
    .filter((text) => text.trim().length > 0)
  const typed = texts.filter((text) => !text.trimStart().startsWith('<system-reminder>'))
  if (typed.length > 0) return typed.join('\n')
  if (blocks.some((block) => block['type'] === 'image')) return CLAUDE_IMAGE_ONLY_TEXT
  return texts.length > 0 ? texts.join('\n') : undefined
}
