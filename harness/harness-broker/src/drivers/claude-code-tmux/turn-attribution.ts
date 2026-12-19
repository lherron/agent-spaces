import type { InputId, TurnId } from 'spaces-harness-broker-protocol'
import { normalizePastedPrompt } from '../prompt-normalize'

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
  | (SubmissionActionBase & { kind: 'absorbed'; turnId: TurnId })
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

type PromptCandidateResult =
  | { kind: 'match'; item: PendingSubmission; absorbedIntoHumanPrompt: boolean }
  | { kind: 'ambiguous'; matchKind: 'exact' | 'contains'; candidates: PendingSubmission[] }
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
    recentDisposedPrompt = rememberPromptHook ? observedContent : undefined
    recentDisposedPromptFromHook = rememberPromptHook && source === 'hook'
    return {
      kind: 'executed',
      ...base(item),
      content: observedContent,
      turnId,
      ...(!samePromptText(observedContent, item.content)
        ? { absorbedIntoHumanPrompt: true as const }
        : {}),
      // Defer the conversation fact to the echo row ONLY when an echo was
      // armed; otherwise this action is the only carrier there will be.
      mintsConversation: source === 'transcript' || !rememberPromptHook,
    }
  }

  const warning = (message: string, raw: unknown): ClaudeAttributionAction => ({
    kind: 'warning',
    message,
    raw,
  })

  /**
   * Resolve which pending submission a native body belongs to.
   *
   * Identity and provider-queue ORDER are the only tiebreakers (T-08204 rev 3).
   * Elapsed time is not evidence: an input can sit in Claude's queue for
   * minutes (207.9s observed on inv-d604db0e) and still execute, so neither the
   * oldest nor the newest candidate may be guessed. When several equally
   * plausible candidates remain, the honest result is `ambiguous`: the caller
   * leaves every candidate pending and records a diagnostic.
   */
  const promptCandidate = (
    content: string,
    eligible: (item: PendingSubmission) => boolean
  ): PromptCandidateResult => {
    // Positive Claude queue evidence fixes FIFO identity among identical
    // bodies. That is the provider's own ordering, not a broker inference.
    const queueEvidenced = (item: PendingSubmission): boolean =>
      item.sawEnqueue || item.drainPending || item.removePending
    const decide = (
      candidates: PendingSubmission[],
      matchKind: 'exact' | 'contains',
      absorbedIntoHumanPrompt: boolean
    ): PromptCandidateResult => {
      if (candidates.length === 0) return undefined
      // Provider queue evidence carries Claude's OWN ordering, so among
      // queue-evidenced duplicates the FIFO head is evidenced, not guessed.
      const evidenced = candidates.filter(queueEvidenced)
      const fifoHead = evidenced[0]
      if (fifoHead !== undefined) return { kind: 'match', item: fifoHead, absorbedIntoHumanPrompt }
      const only = candidates.length === 1 ? candidates[0] : undefined
      // No identity and no provider ordering: refuse to guess by age.
      return only !== undefined
        ? { kind: 'match', item: only, absorbedIntoHumanPrompt }
        : { kind: 'ambiguous', matchKind, candidates }
    }

    const exactMatches = pending.filter(
      (item) => eligible(item) && !item.bodyUnknown && samePromptText(item.content, content)
    )
    if (exactMatches.length > 0) return decide(exactMatches, 'exact', false)

    // Substring attribution is deliberately broker-only. Human/local queue
    // entries have no inputId, so fuzzy matching those would turn arbitrary
    // operator prose into a broker disposition. With multiple broker matches,
    // only a unique longest body is unambiguous.
    const embedded = pending.filter(
      (item) =>
        eligible(item) && item.inputId !== undefined && containsPromptText(content, item.content)
    )
    if (embedded.length === 0) return undefined
    const normalizedLength = (item: PendingSubmission): number =>
      normalizePastedPrompt(item.content).length || item.content.length
    const longestLength = Math.max(...embedded.map(normalizedLength))
    return decide(
      embedded.filter((item) => normalizedLength(item) === longestLength),
      'contains',
      true
    )
  }

  /**
   * Resolve the pending submission a Claude queue row (enqueue, remove,
   * queued_command) refers to. An exact body keeps its FIFO-first identity;
   * otherwise a broker body embedded in the row matches through
   * {@link promptCandidate}. Claude wraps a multi-line paste in
   * `<pasted_content id="N">` on every native surface, so the queue rows of a
   * pasted broker steer never equal the tracked body; an exact-only lookup
   * minted a phantom human submission that later out-ranked the steer.
   */
  const queueRowCandidate = (
    content: string,
    eligible: (item: PendingSubmission) => boolean,
    actions: ClaudeAttributionAction[],
    raw: unknown
  ): PendingSubmission | undefined =>
    pending.find(
      (item) => eligible(item) && !item.bodyUnknown && samePromptText(item.content, content)
    ) ?? takeCandidate(promptCandidate(content, eligible), actions, raw)?.item

  /**
   * Give a content-less queue entry the text a later row named. When the
   * broker or the prompt hook already tracks that text, the two are one
   * submission: the tracked one keeps its identity and takes the queue evidence.
   */
  const nameBodyless = (bodyless: PendingSubmission, content: string): PendingSubmission => {
    const tracked = promptCandidate(
      content,
      (item) => !item.bodyUnknown && !item.sawEnqueue && !item.drainPending && !item.removePending
    )
    if (tracked?.kind !== 'match') {
      bodyless.content = content
      bodyless.bodyUnknown = false
      return bodyless
    }
    const item = tracked.item
    item.sawEnqueue = true
    item.drainPending = bodyless.drainPending
    item.drainOperation = bodyless.drainOperation
    drop(item)
    pending.splice(pending.indexOf(bodyless), 1, item)
    return item
  }

  /**
   * Consume a candidate, turning unresolved ambiguity into a diagnostic.
   * Every candidate stays pending so a later named start, queue operation,
   * recall or teardown can still settle it truthfully.
   */
  const takeCandidate = (
    result: PromptCandidateResult,
    actions: ClaudeAttributionAction[],
    raw: unknown
  ): { item: PendingSubmission; absorbedIntoHumanPrompt: boolean } | undefined => {
    if (result === undefined) return undefined
    if (result.kind === 'ambiguous') {
      actions.push(
        warning('Claude native body matches multiple pending submissions; attribution unresolved', {
          kind: 'claude.ambiguous-submission-attribution',
          matchKind: result.matchKind,
          candidateSubmissionIds: result.candidates.map((item) => item.submissionId),
          observed: raw,
        })
      )
      return undefined
    }
    return { item: result.item, absorbedIntoHumanPrompt: result.absorbedIntoHumanPrompt }
  }

  return {
    get activeTurnId(): TurnId | undefined {
      return activeTurnId
    },

    get pendingCount(): number {
      return pending.length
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
      if (item !== undefined) drop(item)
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
        const candidate = queueRowCandidate(content, (item) => !item.sawEnqueue, actions, operation)
        if (candidate !== undefined) {
          candidate.sawEnqueue = true
        } else if (actions.length === 0) {
          createPending(content, { sawEnqueue: true })
        }
        return actions
      }

      if (op === 'remove') {
        const content = queueRowText(operation)
        const actions: ClaudeAttributionAction[] = []
        const matched =
          content === undefined
            ? undefined
            : queueRowCandidate(
                content,
                (candidate) => !candidate.drainPending && !candidate.removePending,
                actions,
                operation
              )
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
        return []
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
          drop(item)
          actions.push({ kind: 'cancelled', ...base(item), reason: 'recalled' })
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
      let item = queueRowCandidate(prompt, (candidate) => candidate.removePending, actions, raw)
      if (item === undefined && actions.length === 0 && activeTurnId !== undefined) {
        // The attachment is itself the absorption; its `remove` row can trail it.
        const bodyless = firstBodyless()
        item =
          pending.find(
            (candidate) =>
              !candidate.bodyUnknown &&
              candidate.sawEnqueue &&
              samePromptText(candidate.content, prompt)
          ) ?? (bodyless === undefined ? undefined : nameBodyless(bodyless, prompt))
        if (item !== undefined) {
          absorbedBeforeRemove.push(prompt)
          if (absorbedBeforeRemove.length > 64) absorbedBeforeRemove.shift()
        }
      }
      if (item === undefined || activeTurnId === undefined) {
        if (actions.length === 0) {
          actions.push(
            warning(
              item === undefined
                ? 'Unmatched Claude queued_command attachment'
                : 'Claude queued_command attachment has no active turn',
              raw
            )
          )
        }
        // A broker submission stays pending for later native evidence; a human
        // one has none to come, so its words are recorded here and only here.
        if (human && item?.inputId === undefined) {
          if (item !== undefined) drop(item)
          actions.push({ kind: 'recorded', content: prompt, turnId: activeTurnId })
        }
        return actions
      }
      drop(item)
      if (!awaitingEcho()) recentDisposedPrompt = prompt
      return [
        {
          kind: 'absorbed',
          ...base(item),
          ...(holdsMoreThan(prompt, item.content) ? { content: prompt } : {}),
          turnId: activeTurnId,
        },
      ]
    },

    observePlainUser(content, raw, human = false): ClaudeAttributionAction[] {
      const actions = settleOutstandingRemovals(raw)
      if (recentDisposedPrompt !== undefined && samePromptText(content, recentDisposedPrompt)) {
        const disposedOnHookRecord = recentDisposedPromptFromHook
        recentDisposedPrompt = undefined
        recentDisposedPromptFromHook = false
        if (lateQueueRecord === 'bodyless') queueBodyless()
        lateQueueRecord = undefined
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
      const draining = pending.filter((item) => item.drainPending)
      let drained =
        draining.find((item) => !item.bodyUnknown && samePromptText(item.content, content)) ??
        draining[0]
      if (drained?.bodyUnknown === true) {
        drained = nameBodyless(drained, content)
        // Claude can drain several messages into one turn (a resume does): the
        // rows after the first join the turn it opened.
        if (activeTurnId !== undefined) {
          drop(drained)
          if (!awaitingEcho()) recentDisposedPrompt = content
          actions.push({ kind: 'absorbed', ...base(drained), content, turnId: activeTurnId })
          return actions
        }
      }
      if (drained !== undefined) {
        const drainedMatch = takeCandidate(
          promptCandidate(content, (item) => item === drained),
          actions,
          raw
        )
        if (drainedMatch === undefined) {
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
        } else {
          actions.push(execute(drained, true, 'transcript', content))
          return actions
        }
      }

      if (activeTurnId !== undefined) {
        actions.push(warning('Claude plain user row arrived while a turn is active', raw))
        if (human) actions.push({ kind: 'recorded', content, turnId: activeTurnId })
        return actions
      }

      // An ambiguous body still opens its real turn, but claims no broker
      // submission: every candidate stays pending for later native evidence.
      const candidate = takeCandidate(
        promptCandidate(content, (item) => !item.removePending && !item.drainPending),
        actions,
        raw
      )
      actions.push(execute(candidate?.item ?? createPending(content), true, 'transcript', content))
      return actions
    },

    observeInterrupt(raw, context): ClaudeAttributionAction[] {
      recentDisposedPrompt = undefined
      const actions = settleOutstandingRemovals(raw)
      const expected = expectedInterrupts.shift()
      if (expected !== undefined) {
        if (expected.turnId === undefined) return actions
        if (activeTurnId === expected.turnId) activeTurnId = undefined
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
      const match =
        content === undefined
          ? undefined
          : takeCandidate(
              promptCandidate(content, (item) => !item.sawPromptHook),
              actions,
              { kind: 'claude.prompt-hook', content }
            )
      const bodyless = pending.find((item) => item.bodyUnknown)
      // With no turn active, the prompt Claude just submitted left its queue.
      const candidate =
        match === undefined &&
        content !== undefined &&
        activeTurnId === undefined &&
        actions.length === 0 &&
        bodyless !== undefined
          ? nameBodyless(bodyless, content)
          : match?.item
      if (candidate?.sawEnqueue === true) {
        candidate.sawPromptHook = true
        return actions
      }
      if (activeTurnId !== undefined) {
        const item =
          candidate ??
          (content !== undefined
            ? createPending(content, { allocatedTurnId: hintedTurnId, sawPromptHook: true })
            : undefined)
        if (item !== undefined) item.sawPromptHook = true
        return actions
      }

      if (content === undefined) {
        const unambiguous = pending.length === 1 ? pending[0] : undefined
        if (unambiguous !== undefined) {
          unambiguous.sawPromptHook = true
          actions.push(execute(unambiguous, false, 'hook'))
          return actions
        }
        const turnId = hintedTurnId ?? (options.allocateTurnId() as TurnId)
        activeTurnId = turnId
        actions.push({ kind: 'started', turnId })
        return actions
      }
      const item =
        candidate ?? createPending(content, { allocatedTurnId: hintedTurnId, sawPromptHook: true })
      item.sawPromptHook = true
      actions.push(execute(item, true, 'hook', content))
      return actions
    },

    settleOutstandingRemovals(raw): ClaudeAttributionAction[] {
      return settleOutstandingRemovals(raw)
    },

    observeTurnStarted(turnId, inputId): void {
      if (inputId !== undefined) {
        const named = pending.find((item) => item.inputId === inputId)
        if (named !== undefined) drop(named)
      }
      // If an interrupt-target turn completed before its C-c produced a marker,
      // the next turn start proves that marker will not arrive at this boundary.
      settledInterruptTargets.length = 0
      activeTurnId = turnId
      recentDisposedPrompt = undefined
    },

    observeTurnTerminal(turnId): void {
      for (let index = expectedInterrupts.length - 1; index >= 0; index -= 1) {
        if (expectedInterrupts[index]?.turnId === turnId) {
          expectedInterrupts.splice(index, 1)
          settledInterruptTargets.push(turnId)
        }
      }
      if (activeTurnId === turnId) activeTurnId = undefined
      recentDisposedPrompt = undefined
    },

    teardown(): ClaudeAttributionAction[] {
      const actions: ClaudeAttributionAction[] = []
      for (const item of [...pending]) {
        drop(item)
        if (item.drainPending && item.drainWarned) continue
        actions.push({ kind: 'cancelled', ...base(item), reason: 'teardown' })
      }
      recentDisposedPrompt = undefined
      return actions
    },
  }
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
