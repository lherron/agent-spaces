# 8. The harness broker

`harness-broker` hosts one harness invocation per process behind the `harness-broker/0.3` JSON-RPC protocol
(stdio for tools and tests, unix socket for HRC's durable runtimes) and normalizes the harness's native events into
the invocation event vocabulary. Code: `harness/harness-broker/src/{cli.ts,broker.ts,broker-methods.ts,
operator-cli.ts,invocation-*.ts,drivers/}`, protocol in `contracts/harness-broker-protocol`, client in
`contracts/harness-broker-client`, the matrix in `scripts/pre-hrc-broker-matrix-e2e.ts`. Repo notes: `AGENTS.md`
"Broker Injection Doors" and `harness/harness-broker/AGENTS.md`.

## Sub-features

- `harness-broker run --transport stdio|unix`; `broker.hello` answers `brokerInfo`, `protocolVersion`,
  `capabilities` (transports, inspection) and `drivers[]` (`kind`: `codex-app-server`, `codex-desktop`, `muse-serve`,
  `muse-cli-tmux`, `arris-resident`, `claude-code-tmux`, `claude-code-hrcpty`, `antigravity-acp`,
  `antigravity-cli-hrcpty`, `muse-cli-hrcpty`) each with `version`, `available`, `capabilities` and `evidenceAuthority`.
  `turn-bracket` is `hook` for both Claude and both Antigravity drivers, and `native` for the other six.
  `claude-desktop` (2173896b…71dfe13f, T-14465..T-14467) exists only inside a `desktop-join --harness
  claude-desktop` process. Its Unix broker gives it the desktop slot in place of `codex-desktop`
  (`harness/harness-broker/src/desktop-join.ts#runDesktopJoin`). It supports steer-only admission with transcript
  landing evidence and has no interrupt support
  (`harness/harness-broker/src/drivers/claude-desktop/driver.ts#capabilities`).
- **The Rust broker, `harness-broker-experimental` (a61f8374..4268d112).** It ships in each macOS and Linux release (not Windows) and runs the seats
  the worker policy names (feature 6): faber's Codex and rector's Claude on 2026-12-21. CLI: `--release-info`, `drivers
  --json` (three drivers), `run --transport stdio|unix`; anything else prints a one-line `Usage:` error, exit 1. It
  answers `harness-broker/0.2` only (0.3 alone is refused, -32003). Stdio lists only `codex-app-server` and has no
  `broker.health` (-32601); unix needs a socket, event ledger, runtime identity and attach token file. The `fake-codex`
  row passes through it with the same 26 events (`ASP_MATRIX_HARNESS_BROKER_BIN`, an absolute path). Its `evidence-read`
  runs in the release's Bun payload; the checkout broker's answers `offline_schema_unsupported`, exit 2 (2026-12-07,
  `T-15950/08-harness-broker/drive.txt`). Claude public progress (b375299a, signed narration rows emitted as non-final
  assistant messages) exists only in the Bun broker (source), so Rust Claude seats should drop it.
- **Claude setup token (e8ab9ea0).** A managed Claude launch loads `~/.config/praesidium/claude-oauth-token`, when
  present, into `CLAUDE_CODE_OAUTH_TOKEN`; an empty file or one with an inner newline fails the launch `Invalid Claude setup token
  file`, exit 1, and a missing one changes nothing. Driven through `tmux-launch` with a scratch `HOME`, a fake token and
  `/bin/sh` as the child, from the checkout and from release 335d8f60 (2026-12-21, `T-17076/08-harness-broker/drive.txt`).
  The file is absent on max3.
- **Unknown Claude transcript rows** raise `capture.warning` (`Unknown Claude transcript row type: <type>`) in the Bun broker;
  the Rust one drops them silently (source). Ignored without a warning: `api-request-route` (fee349eb), `call-started` and
  `data-flow-incomplete` rows and the `system:local_command` subtype (7f79c03c; `native-types.ts`), and the
  attachments `critical_system_reminder` and `read_truncation_notice` (efab75fd), all in the deployed d4ee2111. A broker keeps
  the release it launched on, so a seat older than a fix keeps warning. The 27 warnings of the 15 hours after d4ee2111 went
  live were 25 `command_permissions` attachments, kept loud on purpose (`native-types.ts` says why), one `compact_boundary`
  system row, which a compaction writes, and one hook with no name (2026-12-28, `T-17844/08-harness-broker/drive.txt`;
  the checkout's reader in process, `route-row.ts`).
- **Codex startup is timed per stage (cec2af93, T-14825).** A stalled `codex-app-server` start fails `Startup timed out
  in <initialize|initialized|hook-trust|thread-start|thread-resume> after N ms` (-32006, `invocation.failed` payload
  `{stage, elapsedMs, timeoutMs}`); both compilers default `startupTimeoutMs` to 60 000 per stage
  (`compiler/agent-spaces/src/broker-invocation.ts#DEFAULT_BROKER_STARTUP_TIMEOUT_MS`,
  `crates/raspd/src/compile/broker_spec.rs#default_limits`). Driven
  in-process with a fake codex that stalls at thread/start and a 400 ms budget: `thread-start after 402 ms`
  (2026-11-30, `T-14890/08-harness-broker/stage-timeout/`). The codex TUI now starts on the seat's model and effort
  (`-m <model> -c model_reasoning_effort=…`, d8034288), and a codex-tui seat's tmp files are touched every 10 min
  against macOS's 3-day cleaner (ff1c372c); both need a live codex-tui seat (source).
- `antigravity-cli-hrcpty` (ef698b2b, T-13959) is a second hrcpty child driver: it runs the Antigravity CLI (`agy`) in
  an HRC hrc-pty terminal with its own hook bridge (`antigravity-hook`, below) and callback socket, and reads its input
  row from the row-aligned styled capture (T-13960). It has no unavailability check, so it always reports available.
  Since 558f294e and 2031ec56 agy quitting ends the invocation: exit 0 emits `driver.notice
  {ANTIGRAVITY_CHILD_EXITED}`, `continuation.cleared{prompt_input_exit}` and `invocation.exited`; a crash or signal omits
  the clear; an exit before ready fails startup (source,
  `harness/harness-broker/src/drivers/antigravity-cli-hrcpty/driver.ts`).
  An opened turn also proves the start is ready (07adfab5, `test/antigravity-start-ready.test.ts`), subagent hooks are ignored
  (3a2da80b), and `/remote-control on` is typed after startup (e3d9ff90) (the last two source only).
  Live agy rows are `just smoke-antigravity` (authenticated agy on this host), not a verification pass (source).
- `antigravity-acp` (47b7dd0b, harness id `antigravity`) runs `agy` headless over stdio ACP, with the same hook bridge and
  no availability check. `smoke-antigravity` does not cover it; its live row is `bun scripts/admission-matrix.ts --row
  antigravity-acp`, which compiles through the live aspd (source).
- `muse-cli-hrcpty` (dd7e9bcc) hosts Muse Code the same way. Muse's session log owns the turns; its hooks (`muse-hook`,
  below) bind the session and carry mail only. It needs HRC's terminal lease and has no availability check, so `available:
  true` doesn't prove Muse is installed. The seat follows `/clear` or `/resume` to the new session once the old one has ended
  (d9299e80), and a draft scrolled out of view does not read as an empty box (the `selectMuseInput` one-liner in
  `T-17844/08-harness-broker/cmds-w53.txt`). Live proofs, not a verification pass: `just smoke-muse <out>`,
  `scripts/muse-hrcpty-live-e2e.py`, and `scripts/hrcpty-scrolled-draft.py` (paid Claude and Muse) (source).
- **`codex-desktop` steers a running turn (7293ca2f).** Its admission is `queue` and `steer`, with transcript landing evidence.
  A steer waits on the thread's `steer.sock` for the overlay's hook (feature 9), and the rollout's `[hrc:input <id>]` marker
  settles it; if the turn ends first, it starts its own turn. `drivers/codex-desktop/turn-steer.ts` has no committed test
  (source; capabilities driven 2026-12-28).
- `claude-code-hrcpty` (40e7e29b) hosts Claude in an HRC hrc-pty terminal: it dials the ops socket named by HRC's
  terminal lease at invocation start (never from env), holds broker writes for a 3 s human-keystroke idle window
  (a draft idle 30 s is written over) and fails open at 90 s only while Claude's input box is on screen, and counts a
  fresh seat's typed draft as input-ready. Since a7beaf8b (T-16965) a menu or shell mode covering the box means nothing
  is written: past 90 s the write refuses `before_paste`, the broker holds the body and retries, and reports one
  `driver.notice{INPUT_HELD_PANE_NOT_READY}`; queued submissions get the same hold as steers, and a steer is paste,
  confirm the render, then `\r` (1340de00, `runtime/hrcpty.ts`). The input box is recognised as a bordered box, also in
  a ~40-column terminal (335d8f60, `drivers/tmux-shared.ts`). Source and unit tests only
  (`bun test test/runtime/ test/drivers/claude-code-hrcpty/ test/ledger-durability.test.ts`, 130 pass on 2026-12-28);
  the live proof is the `screens` rig case.
- **Claude turn attribution (fa6605c0, b740a224, 46fbed91, 304c9a73, 7369945d, c674c473; source only).** Queue matching
  lives in `drivers/claude-code-tmux/submission-queue.ts`; pasted prompts are normalised for matching only
  (`drivers/prompt-normalize.ts`); one Claude prompt can credit several submissions; image and remote-control messages
  record as `user.message`; a mid-turn mail joined to a person's draft records the whole prompt; `/rename` opens no
  phantom turn. One interrupt marker settles every stop aimed at its turn (ce103767), the transcript is reread 0.25, 1 and
  3 s after a stop (aa1bd2c1), and a slash command frees the seat for the next message once submitted (2be03bc7); unit
  suites `test/drivers/claude-code-tmux/ test/drivers/claude-code-hrcpty/` 162 pass on 2026-12-28. A permission decision the ledger could not record is never released to the provider (cc06eabf). Codex hrcpty seats are not a separate
  driver: `codex-app-server` switches to an attach-only remote TUI when given the lease (947f4296). A refused
  admitted execution reports `not_written` on `input.rejected` (9c2012e1). None of this is reachable without HRC and
  a real harness (source, `sources/08.md` in T-12323).
- Operator verbs against a unix socket: `capture status`, `submission withdraw`, and `capture release`, which is
  retained on the wire but a no-op since T-07883 (every release is refused). `harness-broker drivers [--json]` lists
  the ten drivers (a JSON array) without a socket. `run --transport unix` needs `--socket <path>`.
- The other `cli.ts` verbs are not operator-facing: `run-once` and `validate-start-request` are developer/test debug
  (`validate-start-request --file <json>` refuses an invalid start request, exit 1); `evidence-read` (HRC),
  `desktop-join` (the Codex overlay's discovery hook and, with `--harness claude-desktop`, the Claude Desktop
  overlay's joiner, feature 9; without `--thread`, or with `--harness claude-desktop` and no `--session`, or a
  non-positive `--deadline-ms`, it exits 1 with its two-form usage reported as `desktop-join crashed
  {"kind":"uncaughtException",…}`, before dialing HRC, whose live socket it uses by default (`--hrc-socket`, else
  `HRC_CALLBACK_SOCKET`, else `~/praesidium/var/run/hrc/hrc.sock`), so pass a scratch `--hrc-socket` in any drive), `claude-hook`, `claude-hook-decision`, `codex-hook`, `antigravity-hook`, `muse-hook`,
  `codex-tui-wrapper`, `tmux-launch` and `renderer` are harness plumbing that drivers and hooks invoke.
- The hook verbs (`claude-hook`, `claude-hook-decision`, `codex-hook`) refuse `<verb> requires --socket <path>`, exit 1,
  without `--socket`. A delivery failure (no broker at the socket) exits 0 with empty stdout and `<verb> delivery
  failed: …` on stderr, so a hook never fails the harness. Since 4d3978d1 a 30 s wall deadline ends each one, exit 0,
  even while stdin stays open (`harness/harness-broker/src/drivers/hook-bridge-transport.ts#HOOK_BRIDGE_DEADLINE_MS` in `harness/harness-broker/src/drivers/hook-bridge-transport.ts#runHookBridgeCli`), and `drivers/harness-claude/assets/statusline.sh` limits its background bridge to 3 s of CPU with `ulimit -t 3`.
  The Claude driver passes the bridge command through
  `harness/harness-broker/src/drivers/claude-code-tmux/status-line.ts#CLAUDE_STATUS_LINE_BRIDGE_ENV`.
- `antigravity-hook` keeps none of those rules: it takes its socket from `HARNESS_BROKER_CALLBACK_SOCKET` (no
  `--socket`), and with none or a dead one it prints a fail-open answer (`{"decision":"allow"}` for PreToolUse,
  `{"decision":"stop"}` for Stop, `{}` with no event) and exits 0. PreInvocation is the exception: with a socket set,
  even a dead one, and a payload `cwd` that is missing or not the seat directory, it answers `terminationBehavior:
  terminate` (`antigravity_workspace_mismatch`), exit 0 (2026-12-07). It also has no wall deadline: with stdin left open it
  was still running when a 40 s alarm killed it (exit 142), while `claude-hook` ended at 30.1 s (product gap T-14447;
  still so 2026-12-28, `T-17844/08-harness-broker/drive.txt`).
- `muse-hook --socket <path> --invocation <id>` prints `{}` and exits 0 with no flags, a dead socket or bad JSON, and says
  nothing on stderr. It has no wall deadline either: with stdin held open a 40 s alarm killed it, exit 142 (2026-12-28, T-14447).
- A desktop join takes the next free name when another node owns the one it asked for; a pinned name still refuses
  (8abddc32; `bun test test/desktop-join-scope.red.test.ts`, 13 pass on 2026-12-28).
- **Claude Desktop admission refuses before any socket or HRC dial.** `desktop-join --harness claude-desktop --session
  <id>` (agent fixed to `vega`) reads `$HOME/.claude/sessions/$CLAUDE_PID.json` and, failing, exits 0 with one
  `{"event":"not-admitted","reason":…}` line and an `exit` line in `$HOME/.claude/hrc-desktop/<session>/join.log`:
  `claude_desktop_pid_missing_or_invalid` (no `CLAUDE_PID`), `claude_desktop_registry_row_unavailable` (no row),
  `claude_desktop_registry_row_invalid` (a row that is not an object). A session id outside `[A-Za-z0-9_-]` exits 1
  `Invalid Claude Desktop session ID`. Drive it with `HOME=<scratch>` so nothing lands in `~/.claude` (2026-11-30,
  `T-14890/08-harness-broker/drive.txt`). A real join needs a live Claude Desktop session (doc
  `docs/claude-desktop-join.md`).
- The Claude and Codex hook bridges ask HRC's mail gate (`HRC_MAIL_STOP_SOCKET`, with `HARNESS_BROKER_RUNTIME_ID`)
  before posting to the broker: a Stop hook POSTs `/v1/internal/mail/stop-decision`, a Claude PostToolUse
  `/v1/internal/mail/hint-decision`. Since c7468d1b (R-00605) both carry `X-Praesidium-Caller`: `PRAESIDIUM_CALLER`,
  else `ASP_HANDLE`, omitted when unset or outside the caller grammar (`harness/harness-broker/src/drivers/mail-stop-gate.ts#resolveCaller`).
- The pre-HRC matrix (`bun run smoke:matrix [--config row] [--compile-transport sdk|aspc-rpc] [--json]`): compiles a
  v2 request, starts the broker through the compiled dispatch request, drives a turn, and checks the event types,
  terminal turns and continuation. Rows: `fake-codex`, `unix-jsonrpc-ndjson` (shim-backed, no model), and
  `real-codex`, `codex-tui`, `real-claude-tmux`, `real-muse-serve`, `muse-tmux` (real harnesses and logins).

## How to get to it

`avs broker-hello` for the handshake. The matrix runs from `~/praesidium/agent-spaces` with the Claude seat and
observer variables stripped (`env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u
CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_EXECPATH -u TMUX -u HARNESS_BROKER_OBSERVER_SOCKET -u
HARNESS_BROKER_OBSERVER_MODE -u HRC_PTY_SOCKET -u HRC_MAIL_STOP_SOCKET`), or from a ghostmux surface (skill `ghoste2e`). The real
rows belong to a harness-broker change's own acceptance; a verification pass drives the two shim rows.

## Driving it

```bash
avs broker-hello                                            # harness-broker/0.3, ten drivers available
harness-broker drivers --json                               # the same ten, available: true
env -u CLAUDECODE … bun run smoke:matrix --config fake-codex --json
env -u CLAUDECODE … bun run smoke:matrix --config unix-jsonrpc-ndjson --compile-transport aspc-rpc --json   # flag redundant: the row forces aspc-rpc
harness-broker capture status --socket /tmp/avs-no-such.sock --invocation inv-none --json   # one-line error naming the path, exit 1
harness-broker submission withdraw x --socket /tmp/avs-no-such.sock --reason avs           # same one-line error, exit 1
harness-broker run --transport bogus                        # Unknown or missing transport: bogus, exit 1
harness-broker bogus-verb                                   # usage, exit 1
<active release>/harness-broker-experimental drivers --json  # three drivers
env -u CLAUDECODE … ASP_MATRIX_HARNESS_BROKER_BIN=<active release>/harness-broker-experimental bun run smoke:matrix --config fake-codex --json   # OK, 26 events
harness-broker claude-hook </dev/null                       # claude-hook requires --socket <path>, exit 1
printf '{}' | env -u HARNESS_BROKER_CALLBACK_SOCKET harness-broker antigravity-hook --event PreToolUse   # {"decision":"allow"}, exit 0
sleep 45 | /usr/bin/time -p harness-broker claude-hook --socket <root>/none.sock --event StatusLine   # real ~30, exit 0
node stub-hrc.js <root>/hrc.sock <log> >/dev/null 2>&1 &    # a stub HRC mail socket that logs X-Praesidium-Caller
printf '{"hook_event_name":"Stop"}' | env HRC_MAIL_STOP_SOCKET=<root>/hrc.sock HARNESS_BROKER_RUNTIME_ID=rt-avs \
  ASP_HANDLE=larry@agent-spaces:T-1 harness-broker claude-hook-decision --socket <root>/none.sock   # log: stop-decision caller=larry@…
```

The stub, a spinning bridge for the `ulimit -t 3` check and the commands are in `T-12763/08-harness-broker/`.

## Gotchas

- **An inherited observer socket kills a stdio broker.** `run` reads `HARNESS_BROKER_OBSERVER_SOCKET` (`harness/harness-broker/src/cli.ts#readObserverFlags`;
  HRC sets it for codex/muse viewer seats) and refuses `Broker socket already in use by a live listener: <path>`
  (`harness/harness-broker/src/socket-path.ts#reclaimStaleSocket`) when
  that path is live, before any reply; a non-`observe` `HARNESS_BROKER_OBSERVER_MODE` exits too. `avs broker-hello`
  (and so `avs doctor`) drops `HARNESS_BROKER_OBSERVER_*` from its child since T-12323; strip them yourself for the
  matrix (2026-11-02, `T-12323/index/avs-observer-gap.txt`).

- The matrix has no hrcpty row: hrcpty is proven by the separate admission matrix and `just e2e-hrcpty-driver`
  (real harness, HRC terminal lease), not by a verification pass.
- A hook drive from a seat inherits the seat's `PRAESIDIUM_CALLER`/`ASP_HANDLE`, so the stub logs the seat as the
  caller; set or unset them per case. Synthetic `statusline.sh` input needs a `context_window` object, or the script
  stops at `null: unbound variable` (Claude always sends one) (2026-11-09, `T-12763/08-harness-broker/drive.txt`).
- **The installed broker is the checkout.** `~/.bun/bin/harness-broker` resolves to `harness/harness-broker` in the
  canonical checkout and runs `src/` (its stack traces name `agent-spaces/harness/harness-broker/src/…`), so the
  shim rows and `broker-hello` exercise whatever is saved in the shared tree. HRC's durable runtimes run the aspd
  release's `libexec/harness-broker` instead, or its Rust broker for the agents the worker policy names.
- **Don't queue input on a scratch `codex-desktop` invocation.** It probes every daemon socket in
  `/tmp/codex-daemon-<uid>/` to wake the owning one (b8756a51), and those are live Codex daemons (source).
- Inline from a Claude seat, the leaked `CLAUDE_CODE_*` variables make a child `claude` skip transcript persistence,
  so checks that read the transcript false-negative (`docs/closeout-evidence.md`, "Harness broker matrix"); strip
  them as above.
- The matrix does not use `~/.bun/bin/harness-broker`; unless `ASP_MATRIX_HARNESS_BROKER_BIN` is set, it spawns `harness/harness-broker/bin/harness-broker.js`
  next to the script, so a run from a scratch clone tests that clone (source, `scripts/pre-hrc-broker-matrix-e2e.ts#runRow`).
  Its hello offers only `harness-broker/0.2` (`:673`), so the shim rows prove 0.2 negotiation; `broker-hello` offers
  0.3 and 0.2 and gets 0.3 (2026-10-26, `T-11875/08-harness-broker/drive.txt`).
- `smoke:matrix --json` stdout starts with a `<row>: OK` status line before the JSON report; parse from the first
  `{`. Its `eventTypes` is the sorted set of types seen, not arrival order (2026-10-05,
  `T-10364/08-harness-broker/drive.txt`, `matrix-summary.py` there).
- Bare `harness-broker` (or an unknown verb) prints three `Usage:` blocks: `run --transport stdio`, `capture` and
  `submission`; `drivers` and the plumbing verbs are unlisted. Product gap, T-10365 (open; reproduces 2026-12-28).
  `harness-broker --help` is not a help verb: `Unknown command: --help`, the same usage, exit 1; `drivers --help`
  ignores the flag and lists the drivers, exit 0.
- A driver's `broker.hello` entry is its spec-less upper bound (61bbce19): codex-app-server advertises `finalResponse
  {jsonSchema: true, perTurn: true, strict: true}`, but a TUI spec still refuses a JSON Schema input at
  `invocation.start` (source, not driven).
- Steer is one door (cfe52f71/8ce36a9d, T-13689): a steer lands in every live seat state (held and retried while the
  seat is starting or answering a dialog), a repeated caller `submissionId` replays the first reply and a conflicting
  one is refused, and teardown settles every open submission as `submission.lost{teardown}` (933489c5). The shim rows
  still give 26 events / 17 types with no `submission.lost`; the duplicate-id and hold paths are source only
  (`T-14445/sources/08.md`; a scripted stdio session with a compiled start request would drive them).
- `HARNESS_BROKER_USE_DIST=1` makes the linked broker run `dist/` instead of the checkout's `src/` (source).
- `--compile-transport aspc-rpc` spawns a checkout aspc-facade over stdio; it does not go through aspd. The
  `unix-jsonrpc-ndjson` row forces it (the name is the compile transport, not a broker socket); to compile
  `fake-codex` over aspc-rpc pass the flag to that row.

## Proven when

`broker-hello` returns protocol 0.3 with every driver `available: true`; each shim row reports `status: OK`, 26
events, 1 terminal turn, `continuationObserved: true`, no failures, and the 17-type set (`admission.*`,
`assistant.message.{started,delta,completed}`, `continuation.updated`, `input.accepted`, `invocation.{started,ready}`,
`provider.transcript.reported`, `submission.executed`, `tool.call.{started,delta,completed}`, `turn.{started,
completed}`, `user.message`; no `usage.updated`, since the fixture reports no tokens); the operator verb refusals
exit 1; the Claude/Codex hook verbs refuse without `--socket`, exit 0 on a missing broker and at the 30 s deadline, and
`antigravity-hook` and `muse-hook` answer fail-open, exit 0; a spinning
statusline bridge is gone within seconds; the stub HRC logs the expected caller per case; `desktop-join`'s Claude
admission refusals land in the scratch `join.log` with exit 0; a stalled Codex start names its stage; the Rust broker
lists three drivers and passes the `fake-codex` row.

Driven 2026-12-28 against checkout 25aebfe8 and release d4ee2111's two brokers (T-17844):
`var/wrkq-artifacts/T-17844/08-harness-broker/drive.txt` (row output, `stub-hrc.js`, `spin.js`, `route-row.ts` and
`stage-timeout/` beside it; the T-17076 commands give the same results apart from pids and timings; T-14447 and
T-10365 reproduce).
Not driven: the hrcpty hold rules and the attribution rewrite above (unit tests only), the five real-harness matrix rows (they need model logins and, for tmux rows, a ghostmux surface), the
claude-code-hrcpty, antigravity-cli-hrcpty, muse-cli-hrcpty and antigravity-acp drivers and the Rust Claude routes (need HRC's lease or a
signed-in harness), a live claude-desktop join (needs a Claude Desktop session), agy's exit paths (an exit mid-turn looks to emit no turn terminal, source), the steer duplicate-id and hold paths
(source), `displayCommand` on `tool.call.started` in a live turn (dfbd42b4; the function itself was driven), agy reasoning diagnostics (b81f5015), and the hint's
delivery into a PostToolUse `additionalContext` (needs a live broker socket).
