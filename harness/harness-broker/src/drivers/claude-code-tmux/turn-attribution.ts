import type { InputId, TurnId } from 'spaces-harness-broker-protocol'
import {
  CLAUDE_IMAGE_ONLY_TEXT,
  type PendingSubmission,
  createSubmissionQueue,
  samePromptText,
  warning,
} from './submission-queue'

export type SubmissionActionBase = {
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
  const queue = createSubmissionQueue(options.invocationId)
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
  let interruptExpectationCounter = 0
  /** Stops whose marker row is still owed, each with the turn it was aimed at. */
  const expectedInterrupts: Array<{ id: number; turnId: TurnId | undefined }> = []
  /** A turn ended by itself after it was stopped; its late marker is a duplicate. */
  let markerOwedByEndedTurn = false
  let recentDisposedPrompt: string | undefined
  /** Whether {@link recentDisposedPrompt} was disposed on a HOOK record. */
  let recentDisposedPromptFromHook = false
  /**
   * A late enqueue of the hook-executed prompt was seen; its dequeue is owed.
   * A `bodyless` one only might be: if the prompt's user row arrives before
   * that dequeue, the enqueue was the next message, still waiting in the queue.
   */
  let lateQueueRecord: 'named' | 'bodyless' | undefined
  /** The hook executed the active turn's prompt and its `user` row is still owed. */
  const awaitingEcho = (): boolean =>
    recentDisposedPromptFromHook && recentDisposedPrompt !== undefined && activeTurnId !== undefined

  const clearActiveTurn = (): void => {
    activeTurnId = undefined
    activeTurnParentUuid = undefined
    drainedBatchTurnId = undefined
  }

  const openTurn = (turnId: TurnId): void => {
    activeTurnId = turnId
    activeTurnParentUuid = undefined
    drainedBatchTurnId = undefined
    // An ended turn's marker precedes the next turn's evidence or never comes.
    markerOwedByEndedTurn = false
  }

  /**
   * Claude writes one marker for a turn however often it was stopped, so the
   * turn's end answers every stop aimed at it. One left behind would claim a
   * later turn's marker and leave that turn open.
   */
  const settleExpectedInterrupts = (turnId: TurnId): boolean => {
    const open = expectedInterrupts.filter((expected) => expected.turnId !== turnId)
    const settled = open.length < expectedInterrupts.length
    expectedInterrupts.splice(0, expectedInterrupts.length, ...open)
    return settled
  }

  const executeMany = (
    items: PendingSubmission[],
    rememberPromptHook: boolean,
    source: 'hook' | 'transcript',
    observedContent: string
  ): ClaudeAttributionAction[] => {
    const [item, ...rest] = items
    if (item === undefined) return []
    const joined = queue.takeCoSubmissions(item, rest)
    const turnId = item.allocatedTurnId ?? (options.allocateTurnId() as TurnId)
    openTurn(turnId)
    recentDisposedPrompt = rememberPromptHook ? observedContent : undefined
    recentDisposedPromptFromHook = rememberPromptHook && source === 'hook'
    return queue.execute(item, joined, turnId, observedContent, !recentDisposedPromptFromHook)
  }

  return {
    get activeTurnId(): TurnId | undefined {
      return activeTurnId
    },

    get pendingCount() {
      return queue.pendingCount
    },
    get harnessLocalQueueDepth() {
      return queue.harnessLocalQueueDepth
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
      const { submissionId, allocatedTurnId, inputId } = input
      queue.createPending(input.content, { submissionId, allocatedTurnId, inputId })
    },

    cancelBrokerSubmission(submissionId): void {
      queue.removeByIdentity((item) => item.submissionId === submissionId)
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
      return queue.observeQueueOperation(operation)
    },

    observeQueuedCommand(prompt, raw, human = false): ClaudeAttributionAction[] {
      if (prompt === undefined || prompt.length === 0) {
        return [warning('Claude queued_command attachment has no prompt', raw)]
      }
      const actions: ClaudeAttributionAction[] = []
      const matched = queue.matchAttachment(prompt, raw, actions, activeTurnId !== undefined)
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
          if (primary !== undefined) queue.drop(primary)
          actions.push({ kind: 'recorded', content: prompt, turnId: activeTurnId })
        }
        return actions
      }
      if (!awaitingEcho()) recentDisposedPrompt = prompt
      actions.push(...queue.absorbMany(matched, activeTurnId, prompt))
      return actions
    },

    observePlainUser(content, raw, human = false): ClaudeAttributionAction[] {
      const actions = queue.settleOutstandingRemovals(raw)
      const rowParentUuid = readParentUuid(raw)
      if (recentDisposedPrompt !== undefined && samePromptText(content, recentDisposedPrompt)) {
        const disposedOnHookRecord = recentDisposedPromptFromHook
        recentDisposedPrompt = undefined
        recentDisposedPromptFromHook = false
        if (lateQueueRecord === 'bodyless') queue.enqueueBodyless()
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
        settleExpectedInterrupts(supersededTurnId)
        clearActiveTurn()
        actions.push({ kind: 'interrupted', turnId: supersededTurnId })
      }
      let drained = queue.nextDrain(content)
      if (drained?.bodyUnknown === true) {
        drained = queue.nameBodyless(drained, content)
        // Claude can drain several messages into one turn (a resume does): the
        // rows after the first join the turn it opened.
        if (activeTurnId !== undefined) {
          recentDisposedPrompt = content
          actions.push(...queue.absorbMany([drained], activeTurnId, content, true))
          return actions
        }
      }
      if (drained !== undefined) {
        const drainedMatch = queue.match(content, (item) => item === drained, actions, raw)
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
          recentDisposedPrompt = content
          actions.push(...queue.absorbMany([drained], activeTurnId, content, true))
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
      const taken = queue.match(
        content,
        (item) => !item.removePending && !item.drainPending,
        actions,
        raw
      )
      if (taken.matched.length === 0) taken.matched.push(queue.createPending(content))
      actions.push(...executeMany(taken.matched, true, 'transcript', content))
      if (activeTurnId !== undefined) activeTurnParentUuid = rowParentUuid
      return actions
    },

    observeInterrupt(raw, context): ClaudeAttributionAction[] {
      recentDisposedPrompt = undefined
      const actions = queue.settleOutstandingRemovals(raw)
      const expected = expectedInterrupts.shift()
      if (expected === undefined && markerOwedByEndedTurn) {
        markerOwedByEndedTurn = false
        return actions
      }
      // A stop can precede the evidence that opens its turn; it then has no
      // target of its own and means whichever turn is active now.
      const interrupted = expected?.turnId ?? activeTurnId
      if (interrupted === undefined) {
        if (expected === undefined && context?.precededByStopHookCancelled !== true) {
          actions.push(warning('Claude interrupt row has no active turn', raw))
        }
        return actions
      }
      settleExpectedInterrupts(interrupted)
      if (activeTurnId === interrupted) clearActiveTurn()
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
      if (content === undefined) {
        if (activeTurnId !== undefined) return actions
        const unambiguous = queue.onlySubmission()
        if (unambiguous !== undefined) {
          unambiguous.sawPromptHook = true
          actions.push(...executeMany([unambiguous], false, 'hook', unambiguous.content))
          return actions
        }
        const turnId = hintedTurnId ?? (options.allocateTurnId() as TurnId)
        openTurn(turnId)
        actions.push({ kind: 'started', turnId })
        return actions
      }

      const taken = queue.match(content, (item) => !item.sawPromptHook, actions, {
        kind: 'claude.prompt-hook',
        content,
      })
      const matched = taken.matched
      if (activeTurnId === undefined && matched.length === 0 && !taken.ambiguous) {
        // With no turn active, the prompt Claude just submitted left its queue.
        const bodyless = queue.firstUnnamed()
        if (bodyless !== undefined) matched.push(queue.nameBodyless(bodyless, content))
      }
      if (activeTurnId !== undefined || matched.some((item) => item.sawEnqueue)) {
        if (matched.length > 0) queue.coalescePending(matched, content).sawPromptHook = true
        else if (!taken.ambiguous)
          queue.createPending(content, { allocatedTurnId: hintedTurnId, sawPromptHook: true })
        return actions
      }
      if (matched.length === 0)
        matched.push(queue.createPending(content, { allocatedTurnId: hintedTurnId }))
      for (const item of matched) item.sawPromptHook = true
      actions.push(...executeMany(matched, true, 'hook', content))
      return actions
    },

    settleOutstandingRemovals: queue.settleOutstandingRemovals,

    observeTurnStarted(turnId, inputId): void {
      if (inputId !== undefined) {
        queue.removeByIdentity((item) => item.inputId === inputId)
      }
      openTurn(turnId)
      recentDisposedPrompt = undefined
    },

    observeTurnTerminal(turnId): void {
      if (settleExpectedInterrupts(turnId)) markerOwedByEndedTurn = true
      if (activeTurnId === turnId) {
        clearActiveTurn()
      }
      recentDisposedPrompt = undefined
    },

    teardown(): ClaudeAttributionAction[] {
      const actions = queue.teardown()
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
