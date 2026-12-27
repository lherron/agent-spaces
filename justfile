# Agent Spaces v2 justfile

# Each recipe run posts a run.settled fact through the wrkp `just` shim.
# wrkp: run.settled

# rbuild (arris), or a local stand-in on a node without it; see cargo-check.
rbuild := `command -v rbuild || echo scripts/rbuild-local.sh`

# Default recipe
default:
    @just info
    @just --list

# Project information
info:
    @echo "Current Project: spaces"
    @echo "Description: Composable expertise modules, ASP registry"
    @echo "Stack:       TypeScript (Bun workspace)"
    @echo ""
    @echo "Key commands:"
    @echo "  just build     - Build all packages"
    @echo "  just test      - Run tests"
    @echo "  just lint      - Run biome linter"
    @echo "  just verify <module> - Lint, typecheck and test one module"
    @echo "  just build-asp-release - Build an immutable standalone ASP artifact"

# Build all packages
build:
    bun run build

# Run tests
test:
    bun run test

# Run integration tests
test-integration:
    bun run test:integration

# Full unit + integration qualification. Required before a release, not on
# pre-push: the integration suite alone runs ~5 minutes, which is why it sat in
# no gate at all and rotted to 51 reds unnoticed (T-07685).

# Run full unit and integration release qualification.
release-test:
    bun run test:release

# Verify agent resource parity across all integration-test run modes.
verify-agent-resource-parity:
    bun run --filter spaces-integration-tests verify:agent-resources

# --- Room-readiness env lifecycle (T-06887 convention; host-agnostic names) ---
# The e2e suite (integration-tests/tests) is hermetic: it drives the asp CLI
# against in-repo fixtures using the claude/codex SHIMS, never real agent binaries
# or the verdaccio registry, so env-up needs no host services — only the image
# substrate (bun/node/git) plus a built workspace. The deeper real-binary broker
# matrix (`bun run smoke:matrix`) is a separate, credential-gated e2e and is NOT
# wired here on purpose: it needs live codex/claude auth, which is not substrate.

# Provision the e2e environment (idempotent, self-healing, no host services)
env-up:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "==> env-up: agent-spaces"
    # Substrate preflight — name the one missing tool instead of failing deep in
    # a test with a bare 127. These are image substrate, not project env.
    missing=()
    for tool in bun node git; do
      command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
    done
    if (( ${#missing[@]} > 0 )); then
      echo "env-up: missing substrate: ${missing[*]}" >&2
      echo "        bun/node: build+test runner · git: the integration suite inits a fixture repo" >&2
      exit 1
    fi
    echo "  ok    substrate present: bun node git"
    # Deps + build are what the hermetic e2e cannot do for itself: consumer
    # packages import built workspace dist. Frozen install keeps the lock honest.
    LEFTHOOK=0 bun install --frozen-lockfile >/dev/null
    echo "  ok    dependencies installed (frozen lockfile)"
    bun run build >/dev/null
    echo "  ok    workspace built ({contracts,core,drivers,compiler,harness,apps}/*/dist)"
    echo "==> env-up: ready — run 'just e2e'"

# Tear down the e2e environment (safe to run when nothing is up, and twice)
env-down:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "==> env-down: agent-spaces"
    # The suite git-inits fixture registries and writes a shim output file; nothing
    # long-lived is started. Teardown is those ephemeral artifacts alone, kept
    # unconditional so a crashed env-up never blocks cleanup.
    for g in integration-tests/fixtures/*/.git; do
      [[ -e "$g" ]] && rm -rf "$g" && echo "  ok    removed ${g}"
    done
    rm -f /tmp/claude-shim-output.json && echo "  ok    removed shim output"
    echo "==> env-down: clean"

# Run the hermetic e2e suite (provisions its own environment first)
e2e: env-up
    #!/usr/bin/env bash
    set -euo pipefail
    echo "==> e2e: agent-spaces integration suite"
    # Via the root script so the suite runs under the same clone guard as
    # `bun run test:integration`; a bare `bun test` here would let it reach the
    # network and hide the hermeticity the fixtures now depend on.
    bun run test:integration
    echo "==> e2e: green"

# Run linter
lint:
    bun run lint

# Run the claude-code-hrcpty driver against a real `hrc-pty serve` (HRC_PTY_BIN, else hrc-runtime's cargo build)
e2e-hrcpty-driver out:
    bun scripts/hrcpty-driver-live-e2e.ts --out {{out}}

# Attach-before-start live debugger for the real codex-cli-tmux broker path.
debug-codex-tmux-live *args:
    bun scripts/debug-codex-tmux-live.ts --broker-transport stdio {{args}}

# Attach-before-start live debugger over the long-lived broker IPC socket path.
debug-codex-tmux-live-ipc *args:
    bun scripts/debug-codex-tmux-live.ts --broker-transport ipc {{args}}

# Run the live Pi TUI tmux debugger with any supplied script arguments.
debug-pi-tui-tmux-live *args:
    bun scripts/debug-pi-tui-tmux-live.ts {{args}}

# Render normal broker events from an experimental broker observer socket.
debug-broker-events socket *args:
    bun scripts/debug-broker-events.ts --socket {{socket}} {{args}}

# Find likely code entry points for a topic.
discover topic:
    bun scripts/find-entry-points.ts {{topic}}

# Explain a repo area using the shared import graph.
explain area:
    bun scripts/explain-area.ts {{area}}

# Fix lint issues
lint-fix:
    bun run lint:fix

# Run type checker
typecheck:
    bun run typecheck

# Run repo-split boundary + manifest edge checks
check:
    bun scripts/check-boundaries.ts
    bun scripts/check-runtime-contract-harness-boundaries.ts
    bun scripts/check-manifest-edges.ts
    bun scripts/check-dependency-pins.ts
    bun scripts/check-suppressions.ts
    bun scripts/check-public-surface.ts
    bun scripts/check-doc-reachability.ts
    bun scripts/check-rule-authoring.ts

# Validate every direct-child agent profile through the production v4 parser
# (T-08701). Defaults to ~/agents; pass one explicit agents root to override.

# Validate direct-child agent profiles with the production parser.
validate-agent-profiles *args:
    bun scripts/validate-agent-profiles.ts {{args}}

# User-runnable resolver capability-matrix gate (T-08706). Sequencing gate for
# the producer-owned harness-selection campaign leg; intentionally NOT wired
# into `verify` or `check`.

# Check the resolver capability matrix for harness selection.
check-harness-selection-matrix:
    bun scripts/check-harness-selection-matrix.ts

# Overlay the Codex desktop-app agent (stella) into the default Codex home and install managed Praesidium CLI hooks
overlay-codex *args:
    bun scripts/sync-agent-to-codex-default.ts --install-hooks --apply {{args}}

# Install the gated Vega Claude Desktop hooks beside existing user hooks.
overlay-claude *args:
    bun scripts/overlay-claude.ts {{args}}

# Regenerate spaces/agent-spaces-manager and the embedded `asp repo init` copy
# from the canonical <agents-root>/spaces/agent-spaces-manager (T-10369).

# Regenerate manager-space copies from the canonical source.
sync-manager-space *args:
    bun scripts/sync-manager-space.ts {{args}}

# `install` depends on this gate so a manager-space copy that drifted from the
# canonical <agents-root>/spaces/agent-spaces-manager never ships (T-10369).
# Nodes without the agents root skip it.

# Fail when the agent-spaces manager-space copies drifted from the canonical one.
check-manager-space:
    #!/usr/bin/env bash
    set -euo pipefail
    canonical="${ASP_AGENTS_ROOT:-$HOME/praesidium/var/agents}/spaces/agent-spaces-manager"
    if [ ! -f "$canonical/space.toml" ]; then
      echo "[check-manager-space] no canonical manager space at $canonical; skipping"
      exit 0
    fi
    bun scripts/sync-manager-space.ts --check --source "$canonical"

# `build` runs FIRST so the gate is self-provisioning from a virgin clone: consumer
# packages typecheck/test against the workspace's built dist/*.d.ts (imports like
# `spaces-execution` / `agent-scope` resolve from dist, and source-only inference
# widens some keyof types to `string | symbol`). Without a prior build a fresh clone
# fails typecheck where a warm host tree passes — room-readiness gate (T-06887).

# smoke-live covers tests that read this host's live state: the agents root and
# its services, archived transcripts under ~/praesidium/var/wrkq-artifacts, and
# the sibling hrc-runtime checkout. They skip unless ASP_LIVE_TESTS=1, so
# `verify` stays self-contained (T-10161).

# Run the tests that need this host's live state.
smoke-live:
    #!/usr/bin/env bash
    set -euo pipefail
    export ASP_LIVE_TESTS=1
    (cd apps/cli && bun test src/commands/repo/__tests__/manager-space-parity.test.ts)
    (cd harness/harness-broker && bun test test/capture/claude-native-type-coverage.test.ts test/capture/codex-native-type-coverage.test.ts test/drivers/claude-code-tmux/turn-attribution.test.ts)
    (cd contracts/spaces-runtime-contracts && bun test test/runtime-status-vocabulary.red.test.ts)

# `verify` takes the shared verify lock itself (~/praesidium/var/run/
# agent-spaces-verify.lock, which the legacy `lockf -k <lock> just verify`
# wrapper also holds; under it, verify runs inside the outer lock), records
# the holder in agent-spaces-verify.pid beside it, and runs the steps in their
# own process group. `verify-cancel` stops that run by pid and process group;
# never pkill a verify (foundry R-00309, T-10388).

# Verify the modules you changed, e.g. `just verify raspd:muse`; refuses to run without one.
verify *modules:
    @bun scripts/verify.ts {{modules}}

_verify-steps: build check lint typecheck test cargo-check

# Live state (max3: real agy, muse and hrc-pty), so not part of verify; evidence lands under `out`.

# Run the authenticated Antigravity regressions on this host.
smoke-antigravity out: check-harness-selection-matrix
    HRC_PTY_BIN="${HRC_PTY_BIN:-$HOME/praesidium/var/hrc-owner/hrc-runtime-current/bin/hrc-pty}" bun scripts/admission-matrix.ts --row antigravity-cli-hrcpty --artifact-dir {{quote(out + "/admission")}}
    HRC_PTY_BIN="${HRC_PTY_BIN:-$HOME/praesidium/var/hrc-owner/hrc-runtime-current/bin/hrc-pty}" bun scripts/hrcpty-driver-live-e2e.ts --out {{quote(out + "/claude")}}

# Run the authenticated Muse admission row on this host.
smoke-muse out: check-harness-selection-matrix
    HRC_PTY_BIN="${HRC_PTY_BIN:-$HOME/praesidium/var/hrc-owner/hrc-runtime-current/bin/hrc-pty}" bun scripts/admission-matrix.ts --row muse-cli-hrcpty --artifact-dir {{quote(out + "/admission")}}

# Cancel the running `just verify` (another scope's run needs --force).
verify-cancel *args:
    bun scripts/verify-run.ts cancel {{args}}

# Bump the pinned pi agent SDK (@earendil-works/pi-coding-agent, plus the companion
# packages pinned to its version) across every manifest that declares it, then install,
# read the versions back off disk, and import the SDK to prove the tree actually loads.
# No argument targets the registry's `latest`; pass a version to pin a specific
# release. `--check` reports drift without writing; `--no-install` skips install.

# Update the pinned Pi SDK and verify its installed version.
update-pi *args:
    bun scripts/update-pi.ts {{args}}

# Prune stale nested node_modules copies that shadow the root pinned resolution.
# `bun install` never removes a copy an earlier floating specifier materialised, and
# TypeScript resolves from the nearest node_modules — so a corrected manifest plus a
# "no changes" lockfile can still build against the wrong types (T-07690).
# Pass --check to report without deleting.

# Prune stale nested dependencies that shadow pinned packages.
doctor *args:
    bun scripts/workspace-doctor.ts {{args}}

# Clean build artifacts
clean:
    bun run clean

# Rebuild from scratch
rebuild:
    bun run rebuild

# Build the preparation facade and broker with their Bun runtime dependency
# closure. This does not install/activate anything or touch downstream repos.

# Cross-build the native Windows aspd payload from a pinned main commit.
build-raspd-windows commit output:
    #!/usr/bin/env bash
    set -euo pipefail
    commit={{quote(commit)}}
    output={{quote(output)}}
    [[ "$output" = /* && ! -d "$output" ]] || { echo "Expected absolute output file" >&2; exit 1; }
    dirty=$(git status --porcelain --untracked-files=all)
    [[ -z "$dirty" ]] || { echo "Source checkout must be clean" >&2; exit 1; }
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$commit" origin/main || { echo "Expected full commit on origin/main" >&2; exit 1; }
    tmp=$(mktemp -d "${SCRATCH:-${TMPDIR:-/tmp}}/raspd-win.XXXXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    git archive "$commit" crates harness/aspc/package.json contracts | tar -x -C "$tmp"
    target=x86_64-pc-windows-msvc
    cd "$tmp/crates"
    RASPD_SOURCE_COMMIT="$commit" cargo xwin build --locked --release --target "$target" -p raspd --target-dir "$tmp/target"
    mkdir -p "$(dirname "$output")"
    cp "$tmp/target/$target/release/raspd.exe" "$output"
    shasum -a 256 "$output"

# Build an immutable standalone ASP release artifact.
build-asp-release output_root="":
    #!/usr/bin/env bash
    set -euo pipefail
    destination="{{ output_root }}"
    if [ -z "$destination" ]; then
      destination="${ASP_RELEASE_BUILD_ROOT:-$HOME/.local/state/praesidium/asp-release-builds}"
    fi
    bun scripts/asp-release.ts build --output-root "$destination"

# Copy one already-built immutable release into a retained release root. There
# is deliberately no current symlink: installation is distinct from activation.

# Install an existing ASP release artifact into a retained release root.
install-asp-release artifact release_root="":
    #!/usr/bin/env bash
    set -euo pipefail
    destination="{{ release_root }}"
    if [ -z "$destination" ]; then
      destination="${ASP_RELEASE_INSTALL_ROOT:-$HOME/.local/share/praesidium/asp-releases}"
    fi
    bun scripts/asp-release.ts install --artifact "{{ artifact }}" --release-root "$destination"

# Verify identity, immutability, content digests, and in-artifact executable
# resolution for a retained standalone release.

# Inspect a retained ASP release for identity and integrity.
inspect-asp-release release:
    bun scripts/asp-release.ts inspect --release "{{ release }}"

# Isolated aspd preparation-service lifecycle (T-08539, docs/aspd.md). Every
# recipe takes an explicit absolute namespace root; nothing global is touched.
# Install releases with `just install-asp-release <artifact> <ns>/releases`.

# Initialize an isolated aspd namespace.
aspd-init ns codex_path="":
    bun scripts/aspd-service.ts init "{{ ns }}" "{{ codex_path }}"

# Retire the running daemon, select the release, and start it on the same socket.
aspd-activate ns release_id:
    bun scripts/aspd-service.ts activate "{{ ns }}" "{{ release_id }}"

# Start the selected aspd release in the given namespace and read back readiness.
aspd-start ns:
    bun scripts/aspd-service.ts start "{{ ns }}"

# Stop the aspd daemon in the given namespace; safe when it is already stopped.
aspd-stop ns:
    bun scripts/aspd-service.ts stop "{{ ns }}"

# Restart the selected aspd release in the given namespace.
aspd-restart ns:
    bun scripts/aspd-service.ts restart "{{ ns }}"

# Installed releases, selected release, and the running service identity read back over RPC.
aspd-status ns:
    bun scripts/aspd-service.ts status "{{ ns }}"

# T-11835 front door, mirroring hrc-runtime's front-door-enable/disable/status.
# A fronted namespace runs raspd (Rust, from the selected release) on the public
# <ns>/run/aspd.sock and Bun aspd on <ns>/run/aspd-bun.sock, with one ASP_HOME.
# The role lives in <ns>/service/config.json; every aspd-* verb then acts on
# both. Clients are unchanged: HRC_ASPD_SOCKET still names aspd.sock, and HRC
# reconnects per call, so no HRC restart. raspd has its own supervised job
# (com.praesidium.raspd on launchd, praesidium-raspd.service on systemd).
# Go-live on a real node is
# coordinated (plan R4); these recipes take an explicit namespace.

# Put an aspd namespace behind the raspd front door (from direct, or back from sole).
aspd-front-door-enable ns label="":
    bun scripts/aspd-service.ts front-door-enable "{{ ns }}" {{ if label == "" { "" } else { quote(label) } }}

# Take an aspd namespace out of front-door mode (rollback): Bun back on aspd.sock.
aspd-front-door-disable ns:
    bun scripts/aspd-service.ts front-door-disable "{{ ns }}"

# Show whether an aspd namespace is direct, fronted or sole and what each socket answers.
aspd-front-door-status ns:
    bun scripts/aspd-service.ts front-door-status "{{ ns }}"

# T-13018 sole role: raspd alone on aspd.sock, no Bun aspd process, job or
# aspd-bun.sock. Entered only from fronted, and only on a release that declares
# raspd.sole/v1. Rollback is aspd-front-door-enable on the active release.

# Retire Bun aspd from a fronted namespace: raspd serves alone (sole).
aspd-sole-enable ns:
    bun scripts/aspd-service.ts sole-enable "{{ ns }}"

# Check and test the Rust workspace (crates/: raspd, aspd-domain). All
# compilation runs on build1 through rbuild (installed by arris `just install`)
# to keep that load off max3: the build is a Mac-target compile and link check
# (nothing here reads its output), and the tests are cross-built there for the
# Mac and pulled back, then run here (raspd uses macOS-only libc, so its tests
# only run on macOS). rbuild runs each step here when build1 is down and prints
# where it ran; without rbuild, scripts/rbuild-local.sh runs them here the same
# way. The private cardo dep resolves on build1 from the ~/.cargo/git/db rbuild
# mirrors; the env var keeps a local fallback's fetch working.

# Test one crate, or only its tests whose name contains `filter`. A filter that
# matches nothing fails, because cargo itself would pass.
_cargo-test crate filter="":
    #!/usr/bin/env bash
    set -euo pipefail
    export CARGO_NET_GIT_FETCH_WITH_CLI=true
    log=$(mktemp "${SCRATCH:-${TMPDIR:-/tmp}}/cargo-test.XXXXXXXX")
    trap 'rm -f "$log"' EXIT
    {{ rbuild }} --mac cargo test --locked --manifest-path crates/Cargo.toml -p {{ quote(crate) }} {{ if filter == "" { "" } else { quote(filter) } }} 2>&1 | tee "$log"
    if [ -n {{ quote(filter) }} ] && ! grep -qE '^running [1-9]' "$log"; then
      echo "no {{ crate }} test name contains {{ filter }}" >&2
      exit 1
    fi

# Build and test the Rust workspace through rbuild.
cargo-check:
    CARGO_NET_GIT_FETCH_WITH_CLI=true {{ rbuild }} --mac cargo build --locked --manifest-path crates/Cargo.toml
    CARGO_NET_GIT_FETCH_WITH_CLI=true {{ rbuild }} --mac cargo test --locked --manifest-path crates/Cargo.toml

# Build the standalone aspd pilot client (the HRC stand-in) and verify its
# bundled closure is contracts/framing/transport only.

# Build and verify the standalone aspd pilot client.
build-aspd-pilot-client output_root:
    bun scripts/aspd-pilot/build-client.ts "{{ output_root }}"

# Install dependencies
# Pass no-sync=1 to skip syncing the downstream consumer repo (hrc-runtime).
# Linked Git worktrees auto-disable downstream sync and wrapper linking unless force-sync=1
# and/or force-link=1 is passed explicitly.
# After `bun install`, the dependency graph forks:
#   build ─┬─→ publish-canonical ─→ hrc sync
#          └─→ bun link (asp + harness-broker)
# Executable package links run alongside publish+sync.

# Install, build, link, and publish the ASP package set.
install no-sync="" force-sync="" force-link="": check-manager-space
    #!/usr/bin/env bash
    set -euo pipefail
    repo_root="$(git rev-parse --show-toplevel)"
    eval "$(bun scripts/install-policy.ts shell --no-sync="{{ no-sync }}" --force-sync="{{ force-sync }}" --force-link="{{ force-link }}")"
    resolve_consumer() {
      local name="$1"
      local candidate
      for candidate in "$repo_root/../$name" "$repo_root/../../$name" "$HOME/praesidium/$name"; do
        if [ -d "$candidate" ]; then
          (cd "$candidate" && pwd)
          return 0
        fi
      done
      echo "unable to locate downstream consumer repo: $name" >&2
      return 1
    }

    echo "[install] context=${PRAESIDIUM_INSTALL_CONTEXT} sync=${PRAESIDIUM_INSTALL_SYNC_MODE} link=${PRAESIDIUM_INSTALL_LINK_MODE} publish=${PRAESIDIUM_INSTALL_PUBLISH_CHANNEL} tag=${PRAESIDIUM_INSTALL_PUBLISH_TAG}"
    bun run clean
    bun install
    bun scripts/workspace-doctor.ts
    bun run build

    link_pids=()
    if [ "$PRAESIDIUM_INSTALL_LINK_MODE" != "off" ]; then
      if [ "$PRAESIDIUM_INSTALL_LINK_MODE" = "forced" ]; then
        echo "[install] WARNING: force-link enabled from ${PRAESIDIUM_INSTALL_CONTEXT}; updating local asp and harness-broker executables"
      fi
      # Fire executable package links in the background — they only depend on build, not publish.
      ( cd apps/cli && bun link 2>&1 | sed 's/^/[bun-link:asp] /' ) &
      link_pids+=("$!")
      ( cd harness/harness-broker && bun link 2>&1 | sed 's/^/[bun-link:harness-broker] /' ) &
      link_pids+=("$!")
      ( cd harness/harness-broker-pi-sdk && bun link 2>&1 | sed 's/^/[bun-link:harness-broker-pi] /' ) &
      link_pids+=("$!")
      ( cd harness/agent-harness && bun link 2>&1 | sed 's/^/[bun-link:agent-harness] /' ) &
      link_pids+=("$!")
      # spaces-aspc ships the compile-only `aspc` CLI; the cohosted facade bin
      # `aspc-facade` now ships from spaces-aspc-facade. Out-of-repo consumers
      # (taskboard's agent viewer, hrc-server) spawn `aspc-facade run --transport
      # stdio` as a bare executable, so the facade package has to be a linked
      # binary like asp, not only a workspace bin.
      ( cd harness/aspc && bun link 2>&1 | sed 's/^/[bun-link:aspc] /' ) &
      link_pids+=("$!")
      ( cd harness/aspc-facade && bun link 2>&1 | sed 's/^/[bun-link:aspc-facade] /' ) &
      link_pids+=("$!")
    else
      echo "[install] skipping executable links; linked worktree installs must not update local asp or harness-broker executables"
    fi

    # Publish must complete before downstream sync.
    if [ "$PRAESIDIUM_INSTALL_PUBLISH_CHANNEL" = "worktree" ]; then
      just publish-worktree
    else
      just publish-canonical
    fi

    if [ "$PRAESIDIUM_INSTALL_SYNC_MODE" != "off" ]; then
      if [ "$PRAESIDIUM_INSTALL_SYNC_MODE" = "forced" ]; then
        echo "[install] WARNING: force-sync enabled from ${PRAESIDIUM_INSTALL_CONTEXT}; syncing downstream repos"
      fi
      # Resolve + sync each consumer INDEPENDENTLY (T-06819): a repo absent on this
      # node degrades to a warning and never aborts the other consumer's sync. An
      # unguarded `var="$(resolve_consumer …)"` inherits the failing substitution's
      # status under `set -e`, so a missing agent-control-plane used to kill the
      # hrc-runtime sync before it ran. In an `if` condition, `set -e` is suppressed
      # for the substitution, so a missing repo takes the else branch cleanly.
      #
      # `just pull-deps`, NOT `bun run sync:asp` (T-07727). Without `--pull` the
      # sync CLI only REPORTS freshness and exits 0 — it even swallows a registry
      # error into a warning — so the `&&` chain proceeded and hrc-runtime built
      # and published against the OLD lock. A successful install therefore left
      # the running daemon on the previous ASP set, silently, with nothing in the
      # output saying so. `pull-deps` is the command that stale message itself
      # names; it advances the lock, checks coherence, and COMMITS bun.lock in the
      # consumer repo. Deliver that exact lock commit and notify HRC's owner, then
      # build the synchronized source. Release selection and canonical publication
      # remain with HRC's owner.
      if hrc_runtime="$(resolve_consumer hrc-runtime 2>/dev/null)"; then
        bash "$repo_root/scripts/sync-hrc-downstream.sh" "$hrc_runtime" 2>&1 | sed 's/^/[hrc-sync] /'
        echo '[install] HRC release remains local until its owner runs `just install` and `just publish`.'
      else
        echo "[install] downstream consumer hrc-runtime not present on this node; skipping hrc sync" >&2
      fi
    else
      echo "[install] skipping downstream sync (${PRAESIDIUM_INSTALL_CONTEXT}, sync=${PRAESIDIUM_INSTALL_SYNC_MODE})"
    fi

    for link_pid in "${link_pids[@]}"; do
      wait $link_pid
    done

    # HRC compiles through the system aspd, not the linked CLI. Activate the
    # immutable release from this install so profiles and compiler stay aligned.
    # Worktree installs must never replace the system compiler service.
    aspd_namespace="$repo_root/../var/aspd"
    if [ "$PRAESIDIUM_INSTALL_CONTEXT" = "main" ] && [ -f "$aspd_namespace/service/config.json" ]; then
      echo "[install] building and activating system aspd in $aspd_namespace"
      aspd_build_root="${ASP_RELEASE_BUILD_ROOT:-$HOME/.local/state/praesidium/asp-release-builds}"
      aspd_build_report="$(bun scripts/asp-release.ts build --output-root "$aspd_build_root")"
      aspd_artifact="$(bun -e 'console.log(JSON.parse(await Bun.stdin.text()).releasePath)' <<< "$aspd_build_report")"
      aspd_release_id="$(bun -e 'console.log(JSON.parse(await Bun.stdin.text()).releaseId)' <<< "$aspd_build_report")"
      just install-asp-release "$aspd_artifact" "$aspd_namespace/releases"
      # logging.md L1: the system daemon logs under var/logs/agent-spaces; the
      # activation below reloads the job onto the recorded directory.
      bun scripts/aspd-service.ts log-dir "$aspd_namespace" "$repo_root/../var/logs/agent-spaces"
      just aspd-activate "$aspd_namespace" "$aspd_release_id"
      aspd_status="$(bun scripts/aspd-service.ts status "$aspd_namespace")"
      bun -e 'const s = JSON.parse(await Bun.stdin.text()); if (!s.runningEqualsSelected || s.serving?.release?.sourceCommit !== process.argv[1]) throw new Error("system aspd did not activate the installed source commit"); console.log("[install] system aspd serving " + s.serving.release.sourceCommit)' "$(git rev-parse HEAD)" <<< "$aspd_status"
    else
      echo "[install] skipping system aspd activation (context=$PRAESIDIUM_INSTALL_CONTEXT; namespace=$aspd_namespace)"
    fi

# ACP is deliberately NOT synced here. It pins ASP/HRC as operator-managed
# producer tuples and advances them only through its own governed
# `just advance-producers` inside a coordinated deployment window.
# Producer `sync-downstream` must never move that tuple.
# ACP removed its own `sync:asp`
# script in T-07626 (8626af2) and pinned exact versions in the same commit, so
# calling it from here failed every install.
#
# This is the only place ASP knows where its consumer lives; it never appears in source.

# Sync the downstream hrc-runtime consumer to the latest ASP packages.
sync-downstream:
    #!/usr/bin/env bash
    set -euo pipefail
    repo_root="$(git rev-parse --show-toplevel)"
    resolve_consumer() {
      local name="$1"
      local candidate
      for candidate in "$repo_root/../$name" "$repo_root/../../$name" "$HOME/praesidium/$name"; do
        if [ -d "$candidate" ]; then
          (cd "$candidate" && pwd)
          return 0
        fi
      done
      echo "unable to locate downstream consumer repo: $name" >&2
      return 1
    }

    # Resolve + sync each consumer INDEPENDENTLY (T-06819): a repo absent on this
    # node degrades to a warning instead of aborting the other consumer's sync
    # (an unguarded assignment from a failing substitution trips `set -e`).
    #
    # `just pull-deps` is what actually advances the consumer's lock; a bare
    # `bun run sync:asp` only reports and exits 0 (T-07727). This caller builds
    # the synchronized HRC source after delivering its lock and notifying its owner;
    # it does not select or publish an HRC release.
    if hrc_runtime="$(resolve_consumer hrc-runtime 2>/dev/null)"; then
      bash "$repo_root/scripts/sync-hrc-downstream.sh" "$hrc_runtime" 2>&1 | sed 's/^/[hrc-sync] /'
      echo '[sync-downstream] HRC release remains local until its owner runs `just install` and `just publish`.'
    else
      echo "[sync-downstream] hrc-runtime not present on this node; skipping hrc sync" >&2
    fi

# Publish timestamped dev package set to local Verdaccio
publish-dev:
    bun scripts/publish-local-verdaccio.ts

# Publish canonical timestamped package set with landed-source/ref proof
publish-canonical:
    bun scripts/publish-local-verdaccio.ts --channel canonical

# Validate canonical timestamped package set without publishing
publish-canonical-dry-run:
    bun scripts/publish-local-verdaccio.ts --channel canonical --dry-run

# Validate timestamped dev package set without publishing
publish-dev-dry-run:
    bun scripts/publish-local-verdaccio.ts --dry-run

# Publish isolated worktree package set to local Verdaccio
publish-worktree:
    bun scripts/publish-local-verdaccio.ts --channel worktree

# Validate isolated worktree package set without publishing
publish-worktree-dry-run:
    bun scripts/publish-local-verdaccio.ts --channel worktree --dry-run

# Publish exact semver package set to local Verdaccio
publish-semver version tag="latest" force="":
    bun scripts/publish-local-verdaccio.ts --version "{{version}}" --tag "{{tag}}" {{force}}

# Validate exact semver package set without publishing
publish-semver-dry-run version tag="latest":
    bun scripts/publish-local-verdaccio.ts --version "{{version}}" --tag "{{tag}}" --dry-run

# Serve the ACP Session Dashboard (acp-ops-web) against the local dev stack
serve-dashboard:
    cd packages/acp-ops-web && bun run dev

# Grade a built release's private aspd observation kernel at the Cargo-pinned cardo rev.
conform-aspd release workdir artifact_dir:
    python3 conformance/aspd/run.py --release "{{ release }}" --workdir "{{ workdir }}" --artifact-dir "{{ artifact_dir }}"

# Deploy a pinned origin/main commit under the Windows aspd keeper from max3.
aspd-deploy-windows host sha:
    @bash scripts/aspd-service/windows.sh deploy {{quote(host)}} {{quote(sha)}}

# Read Windows aspd socket identity, release selection and keeper ownership as JSON.
aspd-status-windows host:
    @bash scripts/aspd-service/windows.sh status {{quote(host)}}
