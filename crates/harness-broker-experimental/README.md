# Experimental Rust harness broker

Build and run the developer stdio worker from the repository root.

```sh
cargo build --locked --manifest-path crates/Cargo.toml -p harness-broker-experimental
ASP_MATRIX_HARNESS_BROKER_BIN="$PWD/crates/target/debug/harness-broker-experimental" \
  bun run smoke:matrix --config fake-codex --json
ASP_MATRIX_HARNESS_BROKER_BIN="$PWD/crates/target/debug/harness-broker-experimental" \
  bun run smoke:matrix --config real-codex --json
```

The worker accepts `run --transport stdio` and negotiates
`harness-broker/0.2` with one fresh headless Codex app-server invocation and
one initial text input. The matrix compiles the same invocation through the
normal ASP compiler and sends the resulting dispatch request through
BrokerClient. With the override unset, the matrix uses the regular Bun
worker.

The initial user message and delivery bracket are broker records. The
worker commits the app-server's `turn/started` notification to a private
provider transcript and checks its turn ID against the response to
`turn/start`. It projects one delivery bracket and uses the matching
native notifications for tool, assistant, usage, and turn terminal events.
The continuation key comes from Codex's `thread/start` response. After a
completed turn the invocation is ready, so disposal returns the existing
invalid-state error. Closing stdio or sending SIGTERM reaps the owned child.
After child exit or invocation failure, disposal is idempotent.

## Isolated HRC canary

Build a candidate and a Bun comparison from the same clean revision into
separate scratch output roots.

```sh
bun scripts/asp-release.ts build --output-root "$RUST_ARTIFACTS" --codex-canary rust
bun scripts/asp-release.ts build --output-root "$BUN_ARTIFACTS"
```

Stage both with `just install-asp-release` in a private aspd namespace.
Use the isolated HRC daemon recipe and keep its ASP socket fixed while
switching releases. The candidate binds only `codex-app-server` to the Rust
worker. A headless-only restriction in `release.json` applies to the resolved
execution in both ASP compilers. All default releases use the Bun binding.

The Unix worker accepts the HRC lease arguments and retains one live invocation
across controller disconnects. It writes the event ledger before publishing
each event, authenticates and fences replacement controllers, and replays
committed events from their projection cursor. It supports text-only own turns,
steer, stop, and dispose on the retained invocation. ACKs advance a separate
durable cursor. This worker retains the full journal for the lease lifetime.

The candidate covers fresh headless Codex with denied interactive permissions.
Provider-thread resume, worker-process recovery, presented Codex, other
drivers, structured and multimodal input, and offline capture tooling are
outside this canary. The Bun worker and its helper commands remain packaged
in the candidate.
