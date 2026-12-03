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

This canary covers fresh command turns. Resume, additional inputs, interactive
permissions, Unix hosting, reattachment, and release selection are outside
its scope. Provider records in the transcript are available for local
inspection. The worker has no capture replay API. The Rust binary is a
developer entry point outside shared installation and HRC.
