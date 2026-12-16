## Harness Broker Smoke

Run the pre-HRC broker matrix before you call any harness-broker change done. From the repository root:

```bash
bun run smoke:matrix                         # every row
bun run smoke:matrix --config fake-codex     # one row, no auth or network
bun run smoke:matrix --help                  # the current rows and flags
```

Don't report the change complete unless the matrix passed, or you have said clearly what stopped it from
running. From inside a Claude seat, clear the inherited session variables first
(`docs/closeout-evidence.md`, "Harness broker matrix").

The rows are `scripts/pre-hrc-broker-matrix-e2e.ts#MATRIX_ROW_NAMES`:

| Row | Harness |
| --- | --- |
| `fake-codex` | `codex-app-server` against an in-repo fixture |
| `unix-jsonrpc-ndjson` | the same fixture, always compiled over aspc RPC |
| `real-codex` | real `codex`, headless |
| `codex-tui` | real `codex` with its TUI, in tmux |
| `real-claude-tmux` | real `claude`, in tmux |
| `real-muse-serve` | real `muse`, headless |
| `muse-tmux` | real `muse` with its TUI, in tmux |

A row whose binary or tmux is missing fails; nothing is skipped. On a host without one of the real harnesses, run
the rows it can and name the ones you didn't.

Each row compiles a real plan, starts `harness/harness-broker/bin/harness-broker.js run --transport stdio` (or the
binary in `ASP_MATRIX_HARNESS_BROKER_BIN`) and sends the plan's own dispatch request. One command turn must then
meet the event floor in `scripts/pre-hrc-broker-matrix-e2e.ts#verifyBrokerEventFloor`, Codex rows must also report
a continuation, and the final snapshot must hold no undelivered input.

What the matrix does not cover:

- **hrcpty**, which live seats use. For Claude run `just e2e-hrcpty-driver <out>`; for Codex,
  `scripts/codex-hrcpty-live-e2e.ts`.
- **Mid-turn input**, meaning steer, queue and preempt. That is `scripts/admission-matrix.ts`.
- **Structured output.** The driver tests under `harness/harness-broker/test/` cover it.

## Claude structured output needs a warm runtime

Claude has no schema option at launch, so its driver adds the schema directive to an input sent to a running
session and checks the answer at the Stop hook. A cold start puts its first prompt on the launch command line,
where a `responseFormat` has nowhere to ride, so HRC refuses it: `response format json_schema cannot be delivered
on this broker start path`. This is intentional. Never accept a schema the start path can't deliver.
`codex-app-server` has no such limit, because it takes the schema with its initial input.

## Codex.app shim experiment

Off by default (T-04237). To enable it, quit Codex.app and copy `scripts/codex-app-bundle-wrapper` to
`/Applications/Codex.app/Contents/Resources/codex`, with the real binary beside it as `codex.real`.
