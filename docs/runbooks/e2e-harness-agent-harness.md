# Runbook — Native agent-harness release worker e2e

End-to-end verification for the first-party `agent-harness` and
`agent-harness-tmux` drivers. The release-bound compiler must select the same
immutable worker executable for both routes, and that worker must speak the
standard broker protocol directly. The interactive driver consumes a tmux pane
lease and launches a child of the same release executable with
`--agent-harness-role tui-child`. Parent and child communicate over the
standard broker protocol.

## Safety and prerequisites

- Build from a clean checkout of the pushed agent-spaces commit under test.
  The standalone builder stamps the checkout's HEAD and refuses dirty trees.
- Use a direct Bun aspd namespace for this runbook. Fronted raspd forwards
  these compile requests to Bun. Sole raspd refuses both routes with
  `unsupported_harness` (see
  `crates/raspd/src/compile/selection.rs#resolve_selection` and the
  `recipe_not_native` entry in `crates/raspd/dispositions.json`).
- Use an isolated absolute namespace under a scratch root outside the task
  artifact directory. Keep clones, builds, and installed releases there too. Never
  activate the production aspd namespace.
- `tmux`, `jq`, Bun, real OpenAI OAuth credentials, and a valid test agent must
  be available.
- Run the interactive section from a real terminal through ghostmux. Do not run
  it inside a nested Claude session.
- Retain the release inspection, preparation JSON, broker events, pane capture,
  process tree, and cleanup readback under the task artifact directory.

Set an evidence directory and a short, absolute scratch path so the Unix
sockets fit the platform's path budget.

```sh
export AH_E2E_ROOT="/Users/lherron/praesidium/var/wrkq-artifacts/<task-id>/e2e"
export AH_E2E_SCRATCH="$(mktemp -d /tmp/ah-e2e.XXXXXX)"
export AH_E2E_SCRATCH="$(cd "$AH_E2E_SCRATCH" && pwd -P)"
export AH_E2E_NS="$AH_E2E_SCRATCH/ns"
export ASP_USAGE_METRICS_VAR_ROOT="$AH_E2E_SCRATCH/metrics-var"
unset HARNESS_BROKER_OBSERVER_SOCKET HARNESS_BROKER_OBSERVER_MODE
mkdir -p "$AH_E2E_ROOT" "$AH_E2E_SCRATCH"
```

Replace `<task-id>` before running. The artifact directory holds documentation
and small evidence only (under 50 MB); retain bounded transcripts and summaries,
with large raw captures in scratch. Metrics from CLI/worker children must use
the scratch root above; inherited observer settings must never point probes at
a live listener.

## 1. Build and inspect the immutable release

```sh
just build-asp-release "$AH_E2E_SCRATCH/build"
find "$AH_E2E_SCRATCH/build" -maxdepth 1 -type d -name 'asp-*' -print
just inspect-asp-release "$AH_E2E_SCRATCH/build/<release-id>" \
  | tee "$AH_E2E_ROOT/release-inspection.json"
```

The inspection must prove all of the following:

- `agent-harness` is identity-bound and resolves inside the release;
- both `agent-harness` and `agent-harness-tmux` bind explicitly to that one
  executable;
- the executable's real `drivers --json` advertises both names;
- payload digests and embedded release identity match, and
  `assetResolution["photon-wasm"]` identifies the digested sibling WASM asset; and
- `mutableCheckoutReferences` is `false`.

Independent readback:

```sh
RELEASE="$AH_E2E_SCRATCH/build/<release-id>"
"$RELEASE/agent-harness" --release-info | tee "$AH_E2E_ROOT/worker-release.json"
"$RELEASE/agent-harness" drivers --json | tee "$AH_E2E_ROOT/worker-drivers.json"
jq -e '[.[] | select(.kind == "agent-harness" or .kind == "agent-harness-tmux")]
  | length == 2 and all(.available)' "$AH_E2E_ROOT/worker-drivers.json" || exit 1
```

Stop here if the inspector finds an absolute Photon/esbuild path, the
agent-spaces checkout, another build-host path, or either bound driver is
absent. Both `agent-harness` and `agent-harness-tmux` must report available.
Inventory and binding checks prove registration and ownership; they do not
replace the invocation and lifecycle checks below.

## 2. Install and start an isolated aspd namespace

```sh
just aspd-init "$AH_E2E_NS"
just install-asp-release "$RELEASE" "$AH_E2E_NS/releases"
just aspd-activate "$AH_E2E_NS" "$(basename "$RELEASE")"
just aspd-status "$AH_E2E_NS" | tee "$AH_E2E_ROOT/aspd-status.json"
```

Standalone activation is performed by Mable primary or Lance under the service
ownership rule. Installation only stages bytes; `aspd-start` cannot select the
first release in a fresh namespace. Run later worker commands from the installed
copy by setting `RELEASE="$AH_E2E_NS/releases/$(basename "$RELEASE")"`.

Require `frontDoor.mode: direct`, a populated `runningProcess`, a successful
RPC `serving` readback, and `runningEqualsSelected: true`.

## 3. Prepare both routes through aspd

Call `aspc.compileHarnessInvocation` on `$AH_E2E_NS/run/aspd.sock`. The RPC
params wrap the `agent-runtime-compile-request/v2` payload in `compileRequest`;
set the sibling `aspHome` to the scratch ASP home. Use the same semantic agent
declaration twice, with distinct invocation identities and
`compileRequest.requested.harness = agent-harness`. Set
`compileRequest.requested.presentation` to `false` then `true`.
For this no-tools probe, set `compileRequest.hrcPolicy.permissionPolicy` to
`{"mode":"deny","audit":true}` on both requests. The interactive compiler
rejects `ask-client` with `agent_harness_tmux_forbids_ask_client`.

Save both complete JSON-RPC responses and extract each successful `result`
into its preparation file. The result carries the plan at `plan` and the
invocation spec at `plan.execution.dispatchRequest.startRequest.spec` (called
`spec` below).

With the two RPC params files prepared, run from the checkout root:

```sh
AVS=spaces/verify-agent-spaces/skills/verify-agent-spaces/avs
for route in headless interactive; do
  "$AVS" aspc "$AH_E2E_NS/run/aspd.sock" aspc.compileHarnessInvocation \
    "$(cat "$AH_E2E_ROOT/$route-request.json")" > "$AH_E2E_ROOT/$route-rpc.json" || exit 1
  jq -e '.result | select(.ok == true)' "$AH_E2E_ROOT/$route-rpc.json" \
    > "$AH_E2E_ROOT/$route-preparation.json" || exit 1
done
```

`plan.execution.profile` contains hashes and a generated `profileId`; it is not
a `nonInteractive`/`interactive` selector.

The headless response must contain:

```text
plan.selection.presentation = false
plan.execution.driver = agent-harness
plan.execution.hosting.terminalRequired = false
spec.harness.driver = agent-harness
spec.process.execution = native-worker
spec.process.harnessTransport.kind = native-worker
spec.process.command and args absent
spec.interaction.mode = headless
plan.execution.dispatchRequest.runtime.terminalSurface absent
executionRelease.worker.executable = <RELEASE>/agent-harness
executionRelease.worker.hostedDrivers includes agent-harness
```

The interactive response must contain:

```text
plan.selection.presentation = true
plan.execution.driver = agent-harness-tmux
plan.execution.hosting.terminalRequired = true
spec.harness.driver = agent-harness-tmux
spec.process.execution = native-worker
spec.process.harnessTransport.kind = native-worker
spec.process.command and args absent
spec.interaction.mode = interactive
spec.driver.terminalHost = tmux
plan.execution.dispatchRequest.runtime.terminalSurface absent until dispatch
executionRelease.worker.executable = <RELEASE>/agent-harness
executionRelease.worker.hostedDrivers includes agent-harness-tmux
```

For both responses verify semantic agent/project roots, run mode,
scope/lane/run/host-session/generation identities, declared and resolved model,
reasoning level, OAuth provider binding, permission policy, continuation, and
invocation hash inputs. A missing worker binding must fail compilation with
`release_worker_driver_unavailable` and omit `executionRelease`. Allocate the
interactive pane lease only after a successful compile.

## 4. Headless real turn

Launch exactly the returned executable with the ordinary release-worker argv:

```sh
"$(jq -er '.executionRelease.worker.executable' "$AH_E2E_ROOT/headless-preparation.json")" \
  run --transport unix --socket "$AH_E2E_SCRATCH/headless.sock"
```

Confirm `executionRelease.worker.argvPrefix` matches `run --transport unix`.
Through the standard broker client, send the frozen `startRequest` from
`plan.execution.dispatchRequest`. Forward `dispatchEnv`, `runtime`, and
`lifecyclePolicy` only when present. Once started, submit this prompt.

```text
Reply with exactly HEADLESS-AGENT-HARNESS and nothing else. Do not use tools.
```

Save the NDJSON stream. Pass only if:

- `broker.hello` negotiates the worker protocol from `executionRelease.worker.protocol`
  and its `release` identity matches the inspected release;
- the final text is exact;
- one turn starts and reaches exactly one terminal;
- event `seq` starts at 1 and is gap-free and monotonic;
- continuation is reusable for a second turn;
- interrupt remains ack-backed; and
- the worker process tree contains no agent-harness child.

## 5. Interactive lifecycle proof

Use a real terminal through ghostmux and a valid isolated tmux pane lease.
Start the returned interactive request through its selected release worker on
a separate Unix socket. Create `runtime` in the dispatch options if absent.
Set `runtime.terminalSurface` to the allocated pane lease, preserving the
compiled start request and all other options. The outer driver launches the same
executable in that pane as a `tui-child` broker;
the child owns Pi and `InteractiveMode`.

Capture the parent/child process tree, standard broker handshake, pane output,
and outer invocation events. Require one outer invocation identity and a
gap-free outer event sequence across broker and operator input. Broker-delivered
turn brackets must not be duplicated by child forwarding. Exercise interrupt
and `/quit`: a clean child exit clears continuation with `prompt_input_exit`
and exits the outer invocation without reporting an unexpected disconnect.
Confirm no child, pane lease, or socket remains after cleanup. A single-process
assertion applies only to the headless route.

## 6. Regression gates

After the release proof, headless real turn, and interactive lifecycle proof:

```sh
bun run build
bun run typecheck
bun run lint
bun run check:boundaries
bun run check:manifests
bun run test
```

Run the applicable interactive matrix coverage from the broker guidance and
the published CLI pack smoke. Existing Codex, Claude, generic Pi, Muse,
Arris, Desktop, and direct foreground `asp run` rows must remain green.

## 7. Cleanup

```sh
just aspd-stop "$AH_E2E_NS"
just aspd-status "$AH_E2E_NS" | tee "$AH_E2E_ROOT/aspd-stopped.json"
```

Require no running aspd process, no serving RPC, no broker socket, and no live
tmux pane or worker PID. Retain small evidence in the artifact directory and
record the immutable release identity before retiring the scratch root. Make
the read-only release directories in your scratch root writable before removing
the root. Leave task artifacts and the production namespace in place.
