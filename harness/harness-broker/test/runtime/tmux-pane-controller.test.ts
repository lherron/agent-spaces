import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { BrokerErrorCode } from 'spaces-harness-broker-protocol'
import {
  selectClaudeCodePaneInput,
  selectCodexCliPaneInput,
  selectPiTuiPaneInput,
} from '../../src/drivers/tmux-shared'
import { BrokerError } from '../../src/errors'
import {
  TmuxPaneController,
  TmuxPaneNotQuiescentError,
  TmuxPastedLineConfirmationError,
  createTmuxPaneController,
} from '../../src/runtime/tmux'
import type { TmuxPaneAllowedOps, TmuxPaneControllerLease } from '../../src/runtime/tmux'

type FakeExecCall = {
  argv: string[]
  env?: Record<string, string | undefined> | undefined
}

const ALLOWED_TMUX_VERBS = new Set([
  'capture-pane',
  'delete-buffer',
  'display-message',
  'load-buffer',
  'paste-buffer',
  'send-keys',
])

const FORBIDDEN_TMUX_VERBS = [
  'start-server',
  'kill-server',
  'new-session',
  'new-window',
  'split-window',
  'rename-session',
  'kill-session',
  'attach-session',
  'respawn-pane',
  'set-environment',
]

const baseLease: TmuxPaneControllerLease = {
  paneId: '%12',
  sessionId: '$3',
  windowId: '@7',
  allowedOps: {
    inspect: true,
    sendInput: true,
    sendInterrupt: true,
    capture: true,
    resize: true,
  },
}

function createRecordingController(allowedOps: TmuxPaneAllowedOps = baseLease.allowedOps): {
  controller: TmuxPaneController
  calls: FakeExecCall[]
} {
  const calls: FakeExecCall[] = []
  // Stateful pane model so the confirm-then-submit path (T-01734) resolves
  // deterministically: capture-pane echoes the pasted command while it is still
  // sitting at the prompt, then reports the pane as advanced once Enter lands.
  let lastPasted = ''
  let awaitingSubmit = false
  const controller = createTmuxPaneController({
    socketPath: '/tmp/harness-broker-tmux.sock',
    tmuxBin: '/opt/bin/tmux',
    lease: {
      ...baseLease,
      allowedOps,
    },
    exec: async (argv, options) => {
      calls.push({ argv, env: options?.env })
      const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
      if (verb === 'load-buffer') {
        lastPasted = readFileSync(argv[argv.length - 1] ?? '', 'utf8')
        awaitingSubmit = true
        return { stdout: '', stderr: '' }
      }
      if (argv.includes('send-keys') && argv.includes('Enter')) {
        awaitingSubmit = false
        return { stdout: '', stderr: '' }
      }
      if (verb === 'display-message') {
        return { stdout: '$3\t@7\t%12\n', stderr: '' }
      }
      if (verb === 'capture-pane') {
        // While a paste is awaiting submit the command still sits at the prompt;
        // otherwise the pane has advanced to ordinary terminal output.
        return {
          stdout: awaitingSubmit ? `${lastPasted}\n` : 'captured terminal text\n',
          stderr: '',
        }
      }
      return { stdout: '', stderr: '' }
    },
  })

  return { controller, calls }
}

function tmuxVerbs(calls: FakeExecCall[]): string[] {
  return calls.map((call) => {
    const verb = call.argv.find(
      (part) => ALLOWED_TMUX_VERBS.has(part) || FORBIDDEN_TMUX_VERBS.includes(part)
    )
    if (!verb) {
      throw new Error(`no tmux verb found in argv: ${call.argv.join(' ')}`)
    }
    return verb
  })
}

function createSteerPaneController(
  options: {
    initialInput?: string
    capturedInputs?: string[]
    submitClears?: boolean
  } = {}
): {
  controller: TmuxPaneController
  calls: FakeExecCall[]
  submitted: string[]
  operations: string[]
} {
  const calls: FakeExecCall[] = []
  const submitted: string[] = []
  const operations: string[] = []
  const capturedInputs = [...(options.capturedInputs ?? [])]
  let input = options.initialInput ?? ''
  let loaded = ''
  const controller = createTmuxPaneController({
    socketPath: '/tmp/harness-broker-tmux.sock',
    tmuxBin: '/opt/bin/tmux',
    lease: { ...baseLease },
    exec: async (argv, execOptions) => {
      calls.push({ argv, env: execOptions?.env })
      if (argv.includes('display-message')) {
        return { stdout: `${2 + input.length}\t20\t100\t30\n`, stderr: '' }
      }
      if (argv.includes('capture-pane')) {
        if (capturedInputs.length > 0) input = capturedInputs.shift() ?? ''
        const rendered =
          input.length === 0 ? '\x1b[1m›\x1b[0m \x1b[2mplaceholder\x1b[0m' : `› ${input}`
        return { stdout: `${rendered}\n`, stderr: '' }
      }
      if (argv.includes('load-buffer')) {
        loaded = readFileSync(argv.at(-1) ?? '', 'utf8')
        return { stdout: '', stderr: '' }
      }
      if (argv.includes('paste-buffer')) {
        input += loaded
        operations.push(`paste:${loaded}`)
        return { stdout: '', stderr: '' }
      }
      if (argv.includes('send-keys') && argv.includes('Enter')) {
        operations.push('enter')
        submitted.push(input)
        if (options.submitClears !== false) input = ''
        return { stdout: '', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    },
  })
  return { controller, calls, submitted, operations }
}

describe('TmuxPaneController', () => {
  test('steer writes immediately after two stable empty observations', async () => {
    const { controller, calls, submitted } = createSteerPaneController()

    await controller.sendSteer('broker steer', { selectInput: selectCodexCliPaneInput })

    expect(submitted).toEqual(['broker steer'])
    expect(calls.filter((call) => call.argv.includes('capture-pane'))).toHaveLength(3)
  })

  test('steer waits for human partial input to clear before writing', async () => {
    const { controller, submitted } = createSteerPaneController({
      initialInput: 'human-mid-word',
      capturedInputs: ['human-mid-word', '', ''],
    })

    await controller.sendSteer('broker steer', {
      selectInput: selectCodexCliPaneInput,
      quiescencePollIntervalMs: 1,
    })

    expect(submitted).toEqual(['broker steer'])
  })

  test('steer rejects a pane that never becomes quiescent with a typed reason', async () => {
    const { controller, operations } = createSteerPaneController({
      initialInput: 'human-mid-word',
    })

    const rejection = controller.sendSteer('broker steer', {
      selectInput: selectCodexCliPaneInput,
      quiescenceTimeoutMs: 0,
    })
    await expect(rejection).rejects.toMatchObject({
      reason: 'pane_not_quiescent',
      phase: 'before_paste',
    })
    await expect(rejection).rejects.toBeInstanceOf(TmuxPaneNotQuiescentError)
    expect(operations).toEqual([])
  })

  test('steer body is one indivisible paste followed by one Enter', async () => {
    const { controller, calls, operations, submitted } = createSteerPaneController()

    await controller.sendSteer('atomic-body', { selectInput: selectCodexCliPaneInput })

    expect(operations).toEqual(['paste:atomic-body', 'enter'])
    expect(submitted).toEqual(['atomic-body'])
    expect(calls.filter((call) => call.argv.includes('paste-buffer'))).toHaveLength(1)
    expect(
      calls.some((call) => call.argv.includes('send-keys') && call.argv.includes('atomic-body'))
    ).toBe(false)
  })

  test('steer rejects residual prompt input after the single Enter', async () => {
    const { controller } = createSteerPaneController({ submitClears: false })

    await expect(
      controller.sendSteer('residual-body', {
        selectInput: selectCodexCliPaneInput,
        landingTimeoutMs: 0,
      })
    ).rejects.toMatchObject({ reason: 'pane_not_quiescent', phase: 'after_submit' })
  })

  test('driver selectors distinguish empty and human-populated input regions', () => {
    const base = {
      cursorY: 20,
      paneWidth: 100,
      paneHeight: 30,
    }
    expect(
      selectCodexCliPaneInput({
        ...base,
        cursorX: 2,
        line: '› Ask Codex to do anything',
        styledLine: '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
      }).empty
    ).toBe(true)
    expect(
      selectCodexCliPaneInput({
        ...base,
        cursorX: 7,
        line: '› human',
        styledLine: '\x1b[1m›\x1b[0m human',
      }).empty
    ).toBe(false)
    expect(
      selectClaudeCodePaneInput({
        ...base,
        cursorX: 2,
        line: '❯ ',
        styledLine: '❯ ',
      }).empty
    ).toBe(true)
    expect(
      selectClaudeCodePaneInput({
        ...base,
        cursorX: 2,
        line: '❯ Press up to edit queued messages',
        styledLine: '❯ \x1b[2mPress up to edit queued messages\x1b[0m',
      }).empty
    ).toBe(true)
    expect(
      selectClaudeCodePaneInput({
        ...base,
        cursorX: 28,
        line: '❯ Press up to edit queued messages',
        styledLine: '❯ Press up to edit queued messages',
      }).empty
    ).toBe(false)
    // An idle seat's dim prompt suggestion, as captured live from hrc-pty (T-12094)
    expect(
      selectClaudeCodePaneInput({
        ...base,
        cursorX: 2,
        line: '❯ land it',
        styledLine: '❯ \x1b[0m\x1b[2mland it\x1b[0m',
      }).empty
    ).toBe(true)
    // Undimmed text is editor input even with the cursor at the marker
    expect(
      selectClaudeCodePaneInput({
        ...base,
        cursorX: 2,
        line: '❯ land it',
        styledLine: '❯ land it',
      }).empty
    ).toBe(false)
    expect(selectPiTuiPaneInput({ ...base, cursorX: 0, line: '', styledLine: '' }).empty).toBe(true)
  })

  test('a named Claude box in a narrow terminal is still the input box', () => {
    const look = (rows: string[]) => {
      const cursorY = rows.length - 2
      const line = rows[cursorY] as string
      return selectClaudeCodePaneInput({
        lines: rows,
        line,
        styledLine: line,
        cursorX: line.length,
        cursorY,
        cursorVisible: true,
        paneWidth: 40,
        paneHeight: 41,
      })
    }
    // Top borders as Claude 2.1.353 drew them at 20, 40 and 42 columns.
    for (const top of [
      '─── ↑ 40 more  cl… ─',
      '─── ↑ 3 more  clod-loggia-T-16984-pq3f ─',
      '─── ↑ 3 more ── clod-loggia-T-16984-pq3f ─',
    ]) {
      const input = look([top, '  word88 word89', '─'.repeat(40)])
      expect(input.prompt).toBe(true)
      expect(input.empty).toBe(false)
    }
    // A name that nearly fills the border leaves few leading dashes, or none.
    for (const top of [
      ' clod-agent… ─',
      '── clod-agent-spaces-narrow-check-idqr ─',
      '─── clod-agent-spaces-narrow-check-idqr ─',
    ]) {
      expect(look([top, '❯ first', '  last', '─'.repeat(14)]).prompt).toBe(true)
    }
    expect(look(['  some text', '❯ first', '  last', '─'.repeat(14)]).prompt).toBe(false)
    // The last row repeats when the same text is pasted twice; the box above it does not.
    const border = '─'.repeat(40)
    const once = look([border, '❯ first', '  last', border])
    const twice = look([border, '❯ first', '  lastfirst', '  last', border])
    expect(twice.fingerprint).not.toBe(once.fingerprint)
    const scrolled = look(['─── ↑ 3 more ───', '  lastfirst', '  last', border])
    const further = look(['─── ↑ 5 more ───', '  lastfirst', '  last', border])
    expect(further.fingerprint).not.toBe(scrolled.fingerprint)
  })

  test('pane operations issue only capability-safe tmux verbs', async () => {
    const { controller, calls } = createRecordingController()

    await expect(controller.inspect()).resolves.toEqual({
      paneId: '%12',
      sessionId: '$3',
      windowId: '@7',
      alive: true,
    })
    await controller.sendLiteral('hello $USER')
    await controller.sendEnter()
    await controller.sendKeys('continue')
    await controller.sendPastedLine('very long command --with "$quoted args"')
    await controller.interrupt()
    await expect(controller.capture()).resolves.toBe('captured terminal text\n')
    await controller.resize({ columns: 120, rows: 40 })

    const verbs = tmuxVerbs(calls)
    expect(verbs.every((verb) => ALLOWED_TMUX_VERBS.has(verb))).toBe(true)
    for (const forbiddenVerb of FORBIDDEN_TMUX_VERBS) {
      expect(verbs).not.toContain(forbiddenVerb)
    }
    for (const argv of calls.map((call) => call.argv)) {
      if (
        argv.includes('display-message') ||
        argv.includes('send-keys') ||
        argv.includes('load-buffer') ||
        argv.includes('paste-buffer')
      ) {
        if (!argv.includes('load-buffer')) {
          expect(argv).toContain('-t')
          expect(argv).toContain(baseLease.paneId)
        }
      }
    }
  })

  test('delivers a 100KB prompt through a private file without putting payload bytes in argv', async () => {
    const prompt = `T05577_BEGIN\n${'x'.repeat(100 * 1024)}\nT05577_END`
    const calls: FakeExecCall[] = []
    let loadedText = ''
    let loadedPath = ''
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv, options) => {
        calls.push({ argv, env: options?.env })
        if (argv.includes('load-buffer')) {
          loadedPath = argv.at(-1) ?? ''
          loadedText = readFileSync(loadedPath, 'utf8')
        }
        return { stdout: '', stderr: '' }
      },
    })

    await controller.sendKeys(prompt)

    expect(loadedText).toBe(prompt)
    expect(loadedPath).not.toBe('')
    expect(existsSync(loadedPath)).toBe(false)
    expect(calls.some((call) => call.argv.includes('load-buffer'))).toBe(true)
    expect(
      calls.some(
        (call) =>
          call.argv.includes('paste-buffer') &&
          call.argv.includes('-d') &&
          // Bracketed paste: an unframed paste reaches the TUI in ~1022-byte
          // PTY chunks and Claude Code discards the head (first 1022 bytes lost).
          call.argv.includes('-p') &&
          call.argv.includes(baseLease.paneId)
      )
    ).toBe(true)
    expect(calls.some((call) => call.argv.includes('Enter'))).toBe(true)
    expect(calls.flatMap((call) => call.argv)).not.toContain(prompt)
    expect(calls.some((call) => call.argv.includes('set-buffer'))).toBe(false)
  })

  test('re-presses Enter while the pasted command stays unexecuted, then stops once it advances', async () => {
    // T-01734: a contended/slow shell can swallow the first Enter, leaving the
    // launch command at the prompt. The driver must re-submit until the line
    // advances — and must NOT keep pressing Enter once it has.
    let enters = 0
    let lastPasted = ''
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'load-buffer') {
          lastPasted = readFileSync(argv[argv.length - 1] ?? '', 'utf8')
          return { stdout: '', stderr: '' }
        }
        if (argv.includes('send-keys') && argv.includes('Enter')) {
          enters += 1
          return { stdout: '', stderr: '' }
        }
        if (verb === 'capture-pane') {
          // The first Enter is "lost"; only after the second does the pane advance.
          return { stdout: enters >= 2 ? 'prompt advanced $\n' : `${lastPasted}\n`, stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
    })

    await controller.sendPastedLine('CODEX_HOME=/tmp codex --foo bar')
    expect(enters).toBe(2)
  })

  test('matches a pasted command that capture-pane hard-wraps across lines', async () => {
    // T-01747: capture-pane hard-wraps a long pasted command at the pane width with
    // a newline the command never had. The present-check must still recognise the
    // command (collapsing wrap-newlines to a SPACE used to break the tail match and
    // burn the full present-timeout). Here the command is wrapped INSIDE the tail
    // window; the controller must confirm-present on the first paste (no re-paste).
    let pasteCount = 0
    let ctrlCs = 0
    let enters = 0
    let submitted = false
    const cmd =
      'exec bun /Users/x/praesidium/agent-spaces/harness/harness-broker/src/runtime/tmux-launch-runner.ts --launch-file /tmp/harness-broker/codex-hooks.sock.codex.launch.json'
    const wrapped = cmd.replace(/(.{40})/g, '$1\n')
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'paste-buffer') {
          pasteCount += 1
          return { stdout: '', stderr: '' }
        }
        if (argv.includes('send-keys') && argv.includes('C-c')) {
          ctrlCs += 1
          return { stdout: '', stderr: '' }
        }
        if (argv.includes('send-keys') && argv.includes('Enter')) {
          enters += 1
          submitted = true
          return { stdout: '', stderr: '' }
        }
        if (verb === 'capture-pane') {
          return { stdout: submitted ? 'prompt advanced $\n' : `max3 ~ ❯ ${wrapped}\n`, stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
    })

    await controller.sendPastedLine(cmd)
    expect(pasteCount).toBe(1)
    expect(ctrlCs).toBe(0)
    expect(enters).toBe(1)
  })

  test('re-pastes after a dropped paste, discarding the partial with C-c first', async () => {
    // T-01747: paste-buffer is silently DROPPED if the leased pane's shell PTY is
    // not yet reading on a cold launch. The controller must re-paste (after a C-c
    // to discard any partial, so the re-paste does not concatenate) until the
    // command renders — replacing the codex driver's blind pre-paste sleep and the
    // bare-shell pane a dropped paste used to leave behind.
    let pasteCount = 0
    let ctrlCs = 0
    let enters = 0
    let submitted = false
    let lastPasted = ''
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'load-buffer') {
          lastPasted = readFileSync(argv[argv.length - 1] ?? '', 'utf8')
          return { stdout: '', stderr: '' }
        }
        if (verb === 'paste-buffer') {
          pasteCount += 1
          return { stdout: '', stderr: '' }
        }
        if (argv.includes('send-keys') && argv.includes('C-c')) {
          ctrlCs += 1
          return { stdout: '', stderr: '' }
        }
        if (argv.includes('send-keys') && argv.includes('Enter')) {
          enters += 1
          submitted = true
          return { stdout: '', stderr: '' }
        }
        if (verb === 'capture-pane') {
          // First paste is dropped → only the bare prompt shows; the command renders
          // only after the second paste lands.
          if (pasteCount < 2) {
            return { stdout: 'max3 ~ ❯ \n', stderr: '' }
          }
          return { stdout: submitted ? 'prompt advanced $\n' : `${lastPasted}\n`, stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
    })

    const delivery = await controller.sendPastedLine('CODEX_HOME=/tmp codex --foo bar', {
      requireConfirmation: true,
      presentRetryPolicy: 'fresh-observer',
    })
    expect(pasteCount).toBeGreaterThanOrEqual(2)
    expect(ctrlCs).toBeGreaterThanOrEqual(1)
    expect(enters).toBe(1)
    expect(delivery).toMatchObject({
      confirmed: true,
      captureAvailable: true,
      paste: { attempts: 2, retries: 1 },
      submit: { attempts: 1, retries: 0 },
    })
  })

  test('required renderer launch rejects a lease without capture before writing', async () => {
    const { controller, calls } = createRecordingController({
      ...baseLease.allowedOps,
      capture: false,
    })

    await expect(
      controller.sendPastedLine('exec renderer', { requireConfirmation: true })
    ).rejects.toMatchObject({
      phase: 'capture_unavailable',
      delivery: { confirmed: false, captureAvailable: false, paste: { attempts: 0 } },
    })
    expect(calls).toEqual([])
  })

  test('required renderer launch rejects a paste that is never observed', async () => {
    const originalNow = Date.now
    let syntheticNow = originalNow()
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'capture-pane') syntheticNow += 3_000
        return { stdout: '', stderr: '' }
      },
    })
    Date.now = () => syntheticNow
    try {
      await expect(
        controller.sendPastedLine('exec renderer', {
          requireConfirmation: true,
          presentRetryPolicy: 'fresh-observer',
        })
      ).rejects.toMatchObject({
        phase: 'paste_not_rendered',
        delivery: {
          confirmed: false,
          captureAvailable: true,
          paste: { attempts: 6, retries: 5 },
          submit: { attempts: 0 },
        },
      })
    } finally {
      Date.now = originalNow
    }
  })

  test('required renderer launch rejects a swallowed submit after bounded confirmation', async () => {
    const originalNow = Date.now
    let syntheticNow = originalNow()
    let loaded = ''
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: { ...baseLease },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'load-buffer') loaded = readFileSync(argv.at(-1) ?? '', 'utf8')
        if (verb === 'capture-pane') syntheticNow += 3_000
        // The command appears for paste confirmation but never leaves after Enter.
        return { stdout: loaded.length > 0 ? `${loaded}\n` : '', stderr: '' }
      },
    })
    Date.now = () => syntheticNow
    try {
      const rejection = controller.sendPastedLine('exec renderer', { requireConfirmation: true })
      await expect(rejection).rejects.toMatchObject({
        phase: 'submit_not_confirmed',
        delivery: {
          confirmed: false,
          captureAvailable: true,
          paste: { attempts: 1, retries: 0 },
          submit: { attempts: 5, retries: 4 },
        },
      })
      await expect(rejection).rejects.toBeInstanceOf(TmuxPastedLineConfirmationError)
    } finally {
      Date.now = originalNow
    }
  })

  test('degrades to a single blind Enter when capture is not leased', async () => {
    // Without capture the pane cannot be observed, so the deterministic confirm
    // is impossible; fall back to the legacy gap + single Enter (no capture-pane).
    let enters = 0
    let captures = 0
    const controller = createTmuxPaneController({
      socketPath: '/tmp/harness-broker-tmux.sock',
      tmuxBin: '/opt/bin/tmux',
      lease: {
        ...baseLease,
        allowedOps: { inspect: true, sendInput: true, sendInterrupt: true, capture: false },
      },
      exec: async (argv) => {
        const verb = argv.find((part) => ALLOWED_TMUX_VERBS.has(part))
        if (verb === 'capture-pane') {
          captures += 1
        }
        if (argv.includes('send-keys') && argv.includes('Enter')) {
          enters += 1
        }
        return { stdout: '', stderr: '' }
      },
    })

    await controller.sendPastedLine('CODEX_HOME=/tmp codex')
    expect(enters).toBe(1)
    expect(captures).toBe(0)
  })

  test('capture is gated by allowedOps.capture', async () => {
    const { controller: deniedController, calls: deniedCalls } = createRecordingController({
      ...baseLease.allowedOps,
      capture: false,
    })

    await expect(deniedController.capture()).rejects.toMatchObject({
      code: BrokerErrorCode.CapabilityDenied,
      message: 'capture requires allowedOps.capture',
    })
    expect(deniedCalls).toEqual([])

    const { controller: allowedController } = createRecordingController()
    await expect(allowedController.capture()).resolves.toBe('captured terminal text\n')
  })

  test('resize is gated by allowedOps.resize', async () => {
    const { controller, calls } = createRecordingController({
      ...baseLease.allowedOps,
      resize: false,
    })

    await expect(controller.resize({ columns: 100, rows: 30 })).rejects.toMatchObject({
      code: BrokerErrorCode.CapabilityDenied,
      message: 'resize requires allowedOps.resize',
    })
    expect(calls).toEqual([])
  })

  test('constructor requires inspect, sendInput, and sendInterrupt capabilities', () => {
    for (const requiredCapability of ['inspect', 'sendInput', 'sendInterrupt'] as const) {
      expect(
        () =>
          new TmuxPaneController({
            socketPath: '/tmp/harness-broker-tmux.sock',
            lease: {
              ...baseLease,
              allowedOps: {
                ...baseLease.allowedOps,
                [requiredCapability]: false,
              },
            },
            exec: async () => ({ stdout: '', stderr: '' }),
          })
      ).toThrow(BrokerError)
    }
  })
})
