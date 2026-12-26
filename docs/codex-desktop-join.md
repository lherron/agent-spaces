# Codex Desktop self-join

How a Codex Desktop thread gets its registered Stella address, how to read the
trail it leaves, and what happens to mail across the switch. T-08594
(self-joining Codex Desktop broker) records the ownership ruling and holds the
original design in attachment `ATT-00442`.

## Path

1. The overlay's discovery hook (`~/.codex/.asp-agent-sync/desktop-registration-discovery.mjs`)
   runs on `SessionStart` and on every `UserPromptSubmit`. It resolves the
   active aspd release and spawns `<release>/harness-broker desktop-join`
   detached, then exits 0. The joiner's stdout/stderr are appended to
   `~/.codex/hrc-desktop/<thread>/joiner.stderr.log`.
2. The joiner admits the thread from its rollout's first line, then claims
   `~/.codex/hrc-desktop/<thread>/broker.pid`, the per-thread door.
3. It resolves the project from `wrkq projects --json`. That command is an RPC
   client of the remote ledger. Each successful read is saved to
   `~/.codex/hrc-desktop-registry.json`. When wrkq is slow or down, the joiner
   uses that last-good copy.
4. It serves the broker socket, registers and attaches with HRC, writes
   `join.json` and the address cache `~/.codex/hrc-desktop-scopes/<thread>.json`,
   and logs `joined`. From then on it serves until it is killed.

## Bounds

The joiner has one deadline, `--deadline-ms`, which defaults to 60 s. The wrkq
read is bounded at 5 s and each HRC request at 10 s. A failure inside the
deadline is retried with backoff (0.5 s, 1 s, 2 s and so on, capped at 5 s). A
joiner that has not reached `joined` by the deadline logs `join-deadline`,
releases `broker.pid` and exits. The next hook then tries again.

A later joiner treats a live holder of `broker.pid` as one of:

- **serving**: `join.json` says `joined` for that pid. The later joiner logs
  `already-serving` and exits, whatever the claim's age.
- **joining**: the claim is younger than deadline + 15 s. The later joiner logs
  `join-in-progress` and exits.
- **stalled**: the claim is older than that and the holder never joined. The
  later joiner logs `stalled-holder` and takes over the claim. It sends SIGKILL
  only when `ps` shows the holder is a `desktop-join` for this thread, so a
  reused pid is never signalled.

## join.log

Each line is one JSON object. `pid` is always the process that wrote the line,
and a process it refers to appears as `holderPid`.

| event | meaning |
|---|---|
| `not-admitted` | not a registrable Desktop user thread, e.g. a subagent. Normal. |
| `claimed` | this joiner holds `broker.pid`. `previousHolder` is `dead` or `stalled` when it took over a claim. |
| `already-serving` / `join-in-progress` | another joiner owns the door. This one exits. |
| `stalled-holder` | the previous claim was replaced (see Bounds). |
| `reaped-stale-sockets` | this joiner removed broker sockets left by dead processes. |
| `registry-unavailable` | the wrkq read failed and no last-good copy exists. `retryable` says whether another attempt fits inside the deadline. |
| `registry-last-good` | wrkq failed. The joiner used the saved registry; `ageMs` is that copy's age. |
| `join-transport-error` | an HRC request failed or timed out. It is retried like `registry-unavailable`. |
| `join-deadline` | the joiner gave up at `phase`. `broker.pid` was released. |
| `no-project`, `join-refused`, `serve-failed`, `socket-path-over-budget` | typed refusals. The joiner exits 0. |
| `joined` | registered. `elapsedMs` is the time since the joiner started. |
| `signal` / `crashed` | termination by signal, or by an uncaught throw or rejection. The `phase` field says where. |
| `exit` | the last line from every joiner, with `code` and `phase`. |
| `activation-unreadable`, `no-active-release`, `release-unreadable`, `release-mismatch`, `spawn-failed` | written by the discovery hook (`hook: "discovery"`), which could not start a joiner. |

Only SIGKILL ends a joiner without an `exit` line. For that, read
`joiner.stderr.log` and the next joiner's `claimed` line.

## Delivery into a thread

The app runs each thread in a private Codex process that nothing else can
connect to, so the broker cannot call Codex's `turn/steer`. `codex queue` has no
steer option either. Input reaches the thread in two ways:

- **A turn is running.** The broker holds the message until the thread's next
  hook asks for it on `~/.codex/hrc-desktop/<thread>/steer.sock`. The overlay's
  `desktop-turn-steer.mjs` asks after every tool call (`PostToolUse`) and once
  more when the turn is about to end (`Stop`). Everything waiting goes into the
  running turn together. The broker reports `submission.absorbed` only when the
  rollout shows the message's `[hrc:input <id>]` marker.
- **No turn is running.** The message goes through Codex's own queue and starts
  a turn.

If a turn ends and no hook asked, for example because the app has not loaded the
hooks yet, the message starts its own turn. A message can be withdrawn until a
hook takes it.

`just overlay-codex` installs the hooks. `just install` does not. A thread that was open at the
time picks them up when the app next loads it, and a broker that was running
keeps its old code until it is replaced.

## Mail across the switch

Until `joined`, the PreToolUse hook gives each managed command the provisional
address `<agent>@<project>:codex-<thread>`. It reports `HRC registration:
pending`. Every command that starts after the address cache exists gets the
registered address.

Once registered, every Bash command inherits the allocated seat's
`ASP_HANDLE` for request attribution, including scripts that launch clients
indirectly. Unmanaged commands receive only this hint. They receive no
registration variables while pending.

The managed commands are `prae`, `asp`, `hrc`, `acp` and the owner CLIs. `prae`
names its caller by `HRC_RUNTIME_ID`, which the hook exports from the thread's
`join.json` only while that file says `joined`. Before the join, and under a
provisional address, `prae` refuses with `unknown_caller`. The `wrkc` examples
below describe the owner CLI's behavior and predate prae.

- A command keeps the address it started with. A `wrkc say … --wait` begun
  while pending waits as `codex-<thread>` and consumes a reply sent to that
  address, even after the thread has switched. Incident 2026-10-01: EN-21812
  was `consumed_by_wait` 39 s after the switch.
- A provisional address is not a reliable delivery address. HRC's semantic
  handoff excludes `codex-<uuid>` from implicit creation (`codex_owned` in
  hrc-runtime's `crates/hrc-native/src/server/lifecycle/handoff/mod.rs`).
  Room mail does not go through that guard. It is delivered by the
  `mail-delivery` module in praesidium-kernel, which has no rule for
  provisional addresses. Ordinary placement and delivery policy then apply; do
  not assume mail there can only be consumed by a waiter or poll.
- Earlier addresses remain historical. Mail sent to the provisional address after the switch
  remains addressed there and can enter the module's delivery policy.
  Address new mail to the registered scope.
