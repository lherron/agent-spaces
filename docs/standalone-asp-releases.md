# Standalone ASP releases

ASP can stage its existing preparation facade and harness broker as one immutable,
explicitly selected artifact. The explicit staging recipes below do not publish
packages, link global commands, select a current release, synchronize a
consumer, or touch HRC/ACP. Canonical `just install` also builds and activates
an immutable release when the system aspd namespace is configured; see
[aspd](aspd.md) and
[canonical install and package publication](#canonical-install-and-package-publication)
for that integrated path.

```bash
just build-asp-release /absolute/build-root
just install-asp-release "/absolute/build-root/<release-id>" /absolute/install-root
just inspect-asp-release "/absolute/install-root/<release-id>"
```

On macOS and Linux the release root contains `aspc-facade`, `aspd`, `raspd`, `harness-broker`,
`agent-harness`, `release.json`, immutable assets, and payloads under
`libexec/`. `raspd` is Cargo-native; the other payloads are Bun-compiled.
The launchers export the selected release identity and source
commit, then execute only the sibling payload. Every identity-bound launcher
supports `--release-info`; the worker also supports `drivers --json`.

Builds require a clean checkout so `sourceCommit` names the exact input. The
builder does not install Bun dependencies; prepare those before building.
After a successful build and inspection, the builder prunes its output root,
keeping the newest five releases, the build just completed, and any older release
named in a running process's command line. The scan covers both the configured
root and its real path. A failed reference or
directory scan skips pruning. Hidden in-progress staging directories are untouched.
Retention results or scan errors go to stderr; stdout remains the release inspection.
After a finished activation, a separate step removes installed releases nobody
needs. It keeps the active release, the rollback, the newest three, every release
a running process names or holds open, and every release HRC lists at
`GET /v1/broker-releases`: a finished seat's own release can be the only reader of
evidence HRC has not read yet. The step asks the HRC beside the namespace
(`<root>/run/hrc/hrc.sock` for `<root>/aspd`). Without a complete answer it removes
nothing, warns, and the activation still counts.
The native `raspd` build requires Cargo and its locked dependencies.
On Apple silicon, an available `rbuild` sends the native build to build1 and pulls
the macOS binary back; it falls back locally when build1 is unavailable. Without
`rbuild`, or on other platforms, the native build runs locally.
Bun-compiled payloads embed their runtime module closure. `release.json` binds supported broker drivers to workers and
records the Claude statusline asset digest. The inspector rejects symlinks,
writable content, executable/asset digest drift, path escape, identity mismatch,
bindings to non-identity-bound or missing executables, and bindings absent from
the selected worker's compiled `drivers --json` inventory. Historical v1
releases may omit the additive binding/asset metadata and retain their compiled
semantics.

Installation is staging only. Consumers must select the absolute release path
explicitly; there is no `current` link or activation/rollback protocol in this
step. Native harness binaries, authentication, mutable ASP configuration, and
per-run state remain intentional external inputs.

The real broker matrix can select one release without changing shared links:

```bash
ASP_MATRIX_ASPC_FACADE_BIN=/absolute/release/aspc-facade \
ASP_MATRIX_HARNESS_BROKER_BIN=/absolute/release/harness-broker \
bun run smoke:matrix:aspc --config real-codex --keep-artifacts
```

Codex, Claude, and Pi TUI preparations select `harness-broker`; matrix/evidence
reports record the selected executable and `hostedDrivers`. Pi SDK remains
unbound pending a hermetic release compilation surface, so binding-aware aspd
refuses it before `executionRelease`. Compile RPCs run through the release
facade/aspd and command turns through the selected release worker.

## Native Windows 11 workers

On max3, from a clean checkout with cargo-xwin, run
`just build-raspd-windows <full-commit-on-origin/main> <absolute-output-file>`.
Transfer the executable to the Windows staging directory. Set `$raspd` to
its absolute path and `$digest` to the SHA-256 printed by the recipe.
Check out the same commit on Windows.

Use a clean checkout, Git for Windows, Bun 1.3.8 and PowerShell 7. Make
`claude.exe` and `jq.exe` available on PATH. Run from the checkout with a
writable parent directory. Keep output outside the checkout.

```powershell
bun install --frozen-lockfile --ignore-scripts
if ($LASTEXITCODE) { throw "Dependency install failed" }
$out = Join-Path (Split-Path $PWD.Path) 'releases'
$report = bun scripts/asp-release.ts build --output-root $out --raspd-windows $raspd --raspd-sha256 $digest | ConvertFrom-Json
if ($LASTEXITCODE -or !$report.ok) { throw "Release build failed" }
$root = $report.releasePath
bun scripts/asp-release.ts inspect --release $root
if ($LASTEXITCODE) { throw "Inspection failed" }
$run = Join-Path (Split-Path $PWD.Path) 'run'
New-Item -ItemType Directory -Force $run | Out-Null
& "$root\libexec\aspd.exe" serve --release-root $root --socket "$run\a.sock" --log "$run\aspd.log"
```

Set `ASP_AGENTS_ROOT` and `ASP_HOME` to the node's absolute directories before
starting aspd. Keep AF_UNIX paths short, allowing room for broker hook sockets.
Windows runs raspd alone as `libexec\aspd.exe`. Build and inspection verify
its embedded source commit and digest. See `executables.aspd.implementation`
and `payloadSha256` in release.json. The Bun broker serves Claude HRCPTY
and Codex app-server workers. HRC launches `libexec\harness-broker.exe`
with the supplied argument prefix. A Windows deploy applies the same rule from `windows.ps1`, except for open files,
which Windows itself refuses to delete. NTFS marks
files read-only, so protect the output directory with the user's normal ACLs.

## Canonical install and package publication

On the main checkout, `just install` cleans, installs, and builds; links both
the `asp` CLI and `harness-broker`; publishes one coherent timestamped ASP
package set to the producer's loopback Verdaccio; and synchronizes the one
consumer that follows `latest` — **hrc-runtime** — unless `no-sync=1` is passed.
All packages in a published ASP set must share the same version.

If the system namespace at `../var/aspd` is configured, a main-checkout
`just install` also builds and installs an immutable ASP release, activates
it through `aspd-activate` (restarting the service), and verifies that the
serving source commit matches the installed checkout. Linked worktrees never
activate the system aspd. Any seat may run this install from the main checkout,
including its aspd activation (Lance ruling 2026-10-01). Standalone
`aspd-activate` or `aspd-restart` stays with Mable primary. See the
[aspd service operations](aspd.md#current-service-operations).

Both the install sync and `just sync-downstream` use the
[HRC sync script](../scripts/sync-hrc-downstream.sh). It runs `just pull-deps` in
HRC, delivers any generated `bun.lock` commit to HRC's `origin/main`, notifies
`mable@hrc-runtime:primary` of the push, then runs `bun run build` in HRC.
It refuses dirty locks, unpublished consumer history and incomplete commits.
It does not select or publish an HRC release: the HRC owner runs `just install`,
then the canonical publisher runs `just publish`. Do not weaken it to bare
`bun run sync:asp`: without `--pull` that only reports staleness and exits 0,
silently building against a stale ASP lock (T-07727; delivery: T-11729).

**ACP is not a sync target.** agent-control-plane pins ASP and HRC as
operator-managed *producer tuples* and advances them only through its own
governed `just advance-producers` inside a coordinated deployment window. Its own
`docs/producer-advance.md` (in the agent-control-plane repo) names producer
`sync-downstream` — along with `just pull-deps`, routine `just install`,
and a moving `latest` tag — as a mechanism that must never move that tuple: a
producer's install publishes a node-local set and moves `latest`, and that side
effect is not a release signal for ACP. T-07626 deleted ACP's `sync:asp` script
and pinned exact versions in the same commit, so anything here that calls it
fails the whole install. ACP sitting behind the registry is the intended steady
state, not staleness — the `PRODUCER_PINNED` advisory lines exist so registry
movement stays visible without changing the deployed tuple.

Linked worktrees default to the isolated worktree publication channel and do
not repoint global wrappers or synchronize consumer checkouts. Use
`force-link=1` / `force-sync=1` only for an intentional cutover.

The estate has multiple registry stores, and each consumer resolves the endpoint
in its own `.npmrc`. Publish the coherent set once, then mirror those exact
immutable package tarballs into any other store that must satisfy the lock.
Running producer `just install` independently on each node creates timestamp
churn rather than deploying the same artifact.

## Per-agent Rust worker policy

A standard release includes identity-bound Rust alternatives for Codex and the
two managed Claude Code drivers. It keeps
the existing `workerBindings` defaults. Both compilers read the same
`worker-policy.json` in the ASP service namespace on each qualifying preparation.
A missing policy or an empty `overrides` array selects the default workers.
Use the ASP operator command to validate and atomically publish the entire policy:

```bash
bun scripts/aspd-service.ts worker-policy "$HOME/praesidium/var/aspd" /absolute/policy.json
bun scripts/aspd-service.ts worker-policy "$HOME/praesidium/var/aspd"
```

The Faber cohort policy covers the canonical agent in any project and at
projectless `agent:faber`:

```json
{
  "schemaVersion": "aspd-worker-policy/v2",
  "overrides": [{ "agent": "faber", "scope": "all-projects", "driver": "codex-app-server" }]
}
```

Both compilers use the resolved managed driver and its hosting configuration.
Faber covers terminal-free Codex, tmux Codex, and hrcpty Codex with or without
the viewer. Rector can opt in to `claude-code-hrcpty` and `claude-code-tmux` with
one all-projects entry per driver, including for projectless `agent:rector`.
Both Claude routes require their existing HRC terminal leases with either
viewer setting. Routes outside the policy use their ordinary manifest
bindings. An eligible start whose serving release lacks the qualified
alternative returns `release_worker_driver_unavailable` before HRC hosts it.

The earlier project-scoped format remains readable:

```json
{
  "schemaVersion": "aspd-worker-policy/v1",
  "overrides": [{ "agent": "faber", "project": "agent-spaces" }]
}
```

Activate and verify a compatible release before adding Rector entries. To roll
back Rector, publish the v2 policy with just the Rector Claude entries removed
and verify the remaining entries, including Faber. Do this before any switch
to an older producer that predates Claude alternatives. To disable all cohorts,
the empty v1 policy also works with releases that predate v2. Policy changes
take effect on the next preparation without restarting ASP or HRC. A live HRC
runtime retains its frozen executable and release for warm turns and reattach.
Keep its release available through drain. `prae runtime list --agent faber
--all --json` exposes the frozen selection for an exact runtime. The policy is
an ASP namespace operator file. Runtime selection is visible through Praesidium.

The Rust worker accepts saved Codex threads, initial user text and local images,
and starts that wait for input. Terminal-free Codex also supports per-turn JSON
Schema for the initial or exclusive turn. A saved thread that Codex cannot find
fails the start. The separately staged `--codex-canary rust` build retains its
private headless-only default binding for comparison.
