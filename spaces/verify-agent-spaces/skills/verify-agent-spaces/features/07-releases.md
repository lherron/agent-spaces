# 7. Releases and publish

Three delivery paths leave this repo; the third, `just aspd-deploy-windows`, belongs to the Windows worker (feature 6). An **ASP release** is an immutable directory (bun-compiled `aspd`, `aspc-facade`,
`harness-broker`, `agent-harness`; cargo-built `raspd`, the Rust front door, and `harness-broker-experimental`, the Rust
broker; `libexec/`, `assets/`, `release.json`)
that aspd serves. The **published package
set** is one timestamped version of every ASP package pushed to the Verdaccio at `http://mini:4873/`, which
hrc-runtime follows. `just install` on the canonical checkout does both and activates the system aspd. Code:
`scripts/asp-release.ts` (build, install, inspect CLI over `scripts/asp-release/`), `scripts/publish-local-verdaccio.ts`,
`scripts/lib/asp-publish/pack.ts`, the `install` recipe in `justfile`. Docs: `docs/standalone-asp-releases.md`,
`AGENTS.md` "Build & deploy".

## Sub-features

- `just build-asp-release [output_root]`: refuses a dirty checkout; prints the release's inspection
  (`releaseId` `asp-<sha12>-<UTC stamp>-<rand>`, `sourceCommit`, `capabilities`, `executableResolution`,
  `workerBindings` (10 on 2026-12-28, `muse-cli-hrcpty` the newest; none for `claude-desktop`, which runs inside `desktop-join`, feature 8), `assetResolution`, `runtimeClosure:
  bun-compiled`, `mutableCheckoutReferences: false`). Releases built at or after c9f35e8f carry the capability
  `aspd.fixed-executable-release-root/v1` beside `harness-broker.offline-evidence/v1`; without it aspd activates the
  release in legacy in-place mode (feature 6). Builds since a7bc2bf7 add a third, `raspd.sole/v1`
  (`scripts/asp-release/build.ts#buildRelease`); a sole namespace refuses a release without it (feature 6). Each top-level executable is a launcher script over `libexec/<name>`.
  No hrc-pty or hrcpty executable ships in a release. After the four Bun
  compiles it builds `raspd`, then `harness-broker-experimental` (`cargo build --release --locked`, both recorded in `release.json` as `runtimeClosure:
  cargo-native`; the top-level `runtimeClosure` still reads `bun-compiled`). On Apple silicon with `rbuild` on PATH the
  cargo builds run on build1 and each binary is pulled back, so expect two `rbuild: pulled` lines (8a165df8, `scripts/asp-release/compile.ts#buildNativeExecutable`; stderr
  `rbuild: running on build1:<clone>` and `rbuild: pulled …/aarch64-apple-darwin/release/raspd`). rbuild falls back to a
  local build when build1 is unreachable, and `RBUILD_LOCAL=1` or `~/.rbuild-off` forces local; elsewhere it builds
  with local cargo. A Linux build is a supported shape since dfa8e838 (`release.json` `platform: linux`; raspd pulls the
  Linux-only `icu_collator` crates that `Cargo.lock` pins, never compiled into a darwin build). A Windows release has no shell launchers, no Rust broker and two worker bindings, and ships
  raspd as `libexec/aspd.exe` (source, `scripts/asp-release/build.ts#workerRouting`). `platform` and
  `architecture` are recorded only: nothing in install or activation compares them with the host (source,
  `scripts/asp-release/build.ts#buildRelease`; 2026-11-30). The commit reaches raspd through
  `--config env.RASPD_SOURCE_COMMIT`, and a rebuild at another commit
  on the reused build1 target dir recompiles it (`raspd --version` named fefcf61c after a 93d96239 build in the same
  clone, 2026-11-09). With neither rbuild nor cargo on PATH it refuses `cargo is not on PATH; building raspd needs it…`,
  exit 1, after the Bun compiles.
- **Rust broker alternatives (135c5d1e..4268d112).** `release.json` `workerAlternatives` offers
  `harness-broker-experimental` for `codex-app-server`, `claude-code-hrcpty` and `claude-code-tmux`; the default
  bindings stay on `harness-broker`, and the namespace's worker policy picks an alternative per agent (feature 6).
  `asp-release.ts build --codex-canary|--claude-hrcpty-canary|--claude-tmux-canary rust` moves that driver's default
  instead, one at a time (`select only one worker canary`, `expected --codex-canary rust`, both exit 1 before any
  build); no recipe builds a canary (2026-12-07, `T-15950/07-releases/drive.txt`; a full canary build is source only).
- **Windows raspd (2ce3bbd9).** `just build-raspd-windows <commit> <absolute output file>` cross-builds `raspd.exe` with
  local `cargo xwin` from a `git archive` of the commit and prints its SHA-256 (46 s in the clone on 2026-12-14, a PE32+
  binary naming the commit). It refuses `Expected absolute output file`, `Source checkout must be clean` and `Expected full
  commit on origin/main`. `asp-release.ts build --raspd-windows <file> --raspd-sha256 <hex>` feeds it to a Windows build;
  elsewhere the pair refuses `Windows raspd input is required exclusively for Windows releases`, exit 1, before the output
  root is made (`T-16552/07-releases/drive.txt`).
- **Build-root retention (c96e0364).** After a successful build the output root is pruned to the newest 5 releases,
  the one just built and any release a running process names (`pruneReleases`; stderr
  `[asp-release] retention {kept, removed, inUse, failed}`). Only names matching the release-id
  pattern are candidates: hidden staging dirs and other names survive. The default root is shared with `just install`,
  so never point a drive's build at it. The root defaults to
  `$ASP_RELEASE_BUILD_ROOT` or `~/.local/state/praesidium/asp-release-builds`; a relative root refuses `output root
  must be absolute`, exit 1, before the clean check.
- `just inspect-asp-release <release>`: identity, immutability, digests and in-artifact executable resolution.
- `just install-asp-release <artifact> [release_root]`: copy into a release root; never selects (feature 6
  activates). Installing the same release again is a no-op that returns the existing inspection.
- `just publish-dev-dry-run` (`publish-local-verdaccio.ts --dry-run`): a `NON_CANONICAL publication channel=dev …`
  line, then either `SKIPPED 22 ASP package(s): active tag latest already contains a coherent unchanged ASP
  publish set` with no `DRY_RUN` lines (2026-10-19, 2026-10-26) or `PUBLISHING full ASP wave: …` and one `DRY_RUN
  <pkg>@<version> --tag latest` per package (22 on 2026-10-05 and 2026-11-23: `spaces-config differs from the active
  latest package`). `publish-canonical-dry-run` prints 22 `DRY_RUN`
  lines and no wave, SKIPPED or NON_CANONICAL line; it runs `git fetch --prune origin` first and refuses a dirty
  tree (`Canonical publication requires a clean source tree`) or a HEAD not on `origin/main`.
  `publish-semver-dry-run <version> <tag>` adds `@lherron/agent-spaces` (apps/cli): 23 packages, no wave line.
  `publish-worktree-dry-run` likewise (not driven). A dry run needs Verdaccio reachable (`npm ping`). The real
  publishes (`publish-dev`, `publish-canonical`, `publish-worktree`, `publish-semver`) are operator-only, never
  part of a drive.
- `just conform-aspd <release> <workdir> <artifact_dir>` (d6417322, `conformance/aspd/run.py`): grades a built
  release's raspd observation kernel with cardo's wire and embed suites at the cardo commit `Cargo.lock` pins (since
  f5a5fc73; it matches the cached checkout by its commit, not the directory name). It needs python3 and that commit in
  `~/.cargo/git/checkouts/cardo-*/` (refuses `Cargo checkout for cardo <rev> missing` otherwise), plus local cargo: since
  1fb2805e each run builds `cardo-proof` into its workdir (46 s in all on 2026-12-28, 12 s with `cardo-proof` cached). It starts its own raspd with `--kernel-root <workdir>/var --kernel-instance conformance` (`conformance/aspd/profile.py#AspdProfile.serve_argv`,
  `conformance/aspd/embed_profile.py#make_profile`), so it never touches the system kernel record. Output: `cardo=<rev> release=… protocol=3`, a
  `cardo-cli=<path> version=…` line naming the installed `cardo` CLI (`lattice-v1.44-9-g8f0fb0d`, protocol 3.14, on 2026-12-28,
  newer than the lattice-v1.41 pin), the green count and the embed results (`record`, `standard_ops`, `surface`, `log` pass;
  `reload` n/a). A build of HEAD is green: `aspd: 9/9 green, 22 n/a`, exit 0 (2026-12-28). The 7/9 red of releases from
  1fc9bf92 on (T-15951) ended with 1fb2805e.
  **Grade a release from a clone at its own commit.** The suite comes from the checkout's cardo pin, so HEAD's suite read
  the then-deployed ff5d3168 as 7/9 on 2026-12-14 (protocol 3.11, not 3.12; `T-16552/07-releases/conform-deployed.out`).
  The deployed d4ee2111, built at the same v1.41 pin as HEAD, grades 9/9 on 2026-12-28 (`T-17844/07-releases/conform-deployed/`).
- `bun run check:packs`: packs the 15 boundary packages through the publisher's staged copy and prints `PASS
  <pkg>` (stops at the first `FAIL`); no registry, never writes the checkout.
- `just install [no-sync=1] [force-sync=1] [force-link=1]`: depends on `check-manager-space`, then clean, `bun
  install`, `workspace-doctor`, build, `bun link` of six packages (apps/cli, harness-broker, harness-broker-pi-sdk,
  agent-harness, aspc, aspc-facade), `publish-canonical` (`publish-worktree` in a linked worktree), hrc-runtime
  `pull-deps` and build through `scripts/sync-hrc-downstream.sh` (fast-forwards a clean HRC checkout, accepts only a
  lock-only `chore: sync bun.lock (` commit, **pushes it to HRC `origin/main`** and notifies `mable@hrc-runtime:primary`
  via `wrkc`; since eb6c0d7c a failed notice prints `hrc-sync: WARNING … could not notify its owner` and the install
  carries on, source and `scripts/hrc-downstream-sync.test.ts`, 20 pass on 2026-12-21), then build, install, `aspd-service.ts log-dir` (`var/logs/agent-spaces`) and `aspd-activate` a system
  aspd release (which needs cargo): that re-copies and re-signs `var/aspd/bin/*` and restarts the supervisor jobs
  (launchd on macOS, the systemd user units on Linux; raspd only on the sole system namespace, feature 6). Its
  post-check (justfile:547) reads only `runningEqualsSelected` and
  `serving.release.sourceCommit == HEAD`, not `bin/raspd`'s compiled-in commit or the signature (feature 6). Release
  reclamation (feature 6) runs inside the activation, before that check. Operator-scale; not part of a verification drive unless the task says so.

- `just verify <module>[:<filter>]` (d70c7472, `scripts/verify.ts`) is the pre-push gate for one module. No module, an unknown
  one, an empty filter, `all` with another, or a filter matching no file prints the usage, exit 2, before it takes the lock;
  `all` is CI's. `bun scripts/build-workspaces.ts <package>` builds one package and its dependencies, and an unknown name fails
  `Unknown workspace <name>` (2026-12-28, refusals only, `T-17844/07-releases/drive.txt`).

## How to get to it

Release builds run in a scratch clone: `git clone ~/praesidium/agent-spaces <scratch>/clone && cd
<scratch>/clone && bun install --frozen-lockfile && bun run build` (23 s on 2026-11-09); the release build then needs
`rbuild` (build1) or `cargo` on PATH and the private `cardo` git dependency, which `~/.cargo/git` already caches on max3
(a node without it fetches over ssh from GitHub). The clone's release build took 21 s on 2026-11-09 with raspd on
build1, and 46 s on 2026-12-07 with the Rust broker added. rbuild mirrors the clone to build1 and the mirror outlives `avs scratch down`; see SKILL.md Cleanup. Publish dry-runs pack each package from a staged copy
under `$TMPDIR` and leave the worktree clean; run them in the clone too, since the canonical dry-run fetches into
`.git` (in a clone, `origin` is the local checkout). Inspect and install use an existing release, e.g. the system
one under `~/praesidium/var/aspd/releases/`, into a scratch release root.

## Driving it

```bash
cd <scratch>/clone && touch avs-dirty && bun scripts/asp-release.ts build --output-root <scratch>/refuse; rm avs-dirty  # refuses, exit 1
bun scripts/asp-release.ts build --output-root rel                            # output root must be absolute, exit 1
just inspect-asp-release ~/praesidium/var/aspd/releases/<releaseId>
just install-asp-release ~/praesidium/var/aspd/releases/<releaseId> <scratch>/aspd-ns/releases   # twice: no-op
cd <scratch>/clone && git status --porcelain --untracked-files=all | wc -l      # 0
for n in 1 2 3 4 5 6; do mkdir <scratch>/release-build/asp-00000000000$n-2020010${n}T000000Z-00000$n; done   # plant 6 old releases
just build-asp-release <scratch>/release-build 2> rb.err                       # ok, sourceCommit = clone HEAD; rb.err: two rbuild pulls, retention
<scratch>/release-build/<id>/libexec/raspd --version                           # raspd 0.1.0 (<clone HEAD>)
grep -o 'rev = "[0-9a-f]*"' crates/Cargo.toml; ls -d ~/.cargo/git/checkouts/cardo-*/<rev7>   # the pinned cardo rev is cached
just conform-aspd <scratch>/release-build/<id> <scratch>/conform-work <artifact_dir>/07-releases/conform   # 9/9 green; embed pass
<scratch>/release-build/<id>/harness-broker-experimental drivers --json        # codex-app-server, claude-code-hrcpty, claude-code-tmux
just build-raspd-windows $(git rev-parse origin/main) <scratch>/r.exe           # PE32+, sha256 printed; needs cargo-xwin
just publish-dev-dry-run; git status --porcelain | wc -l                      # SKIPPED 22 or 22 DRY_RUN lines; 0
just publish-canonical-dry-run | grep -c '^DRY_RUN'                            # 22 on the clone's origin/main (the checkout's local main); off it: "not contained by … origin/main", exit 1
touch zz && bun scripts/publish-local-verdaccio.ts --channel canonical --dry-run; rm zz   # clean source tree refusal, exit 1
bun scripts/publish-local-verdaccio.ts --dry-run --version 0.0.0-avs.1 --tag avs | grep -c '^DRY_RUN'   # 23
bun run check:packs | grep -c '^PASS'                                          # 15
env PATH=$HOME/.bun/bin:/usr/bin:/bin bun scripts/asp-release.ts build --output-root <scratch>/nocargo   # no rbuild, no cargo: refuses, exit 1
```

## Gotchas

- `build-asp-release` refuses `source checkout must be clean` when any path is dirty or untracked, including other
  seats' work. Build from a scratch clone, and run the refusal probe there with a planted untracked file: when the
  shared checkout is clean (as on 2026-10-19), `bun scripts/asp-release.ts build` there builds a real release
  instead of refusing. Through `just` in the canonical root a refusal posts a failed `run.settled` for recipe
  `build-asp-release` (`T-10300/07-releases/drive.txt` shows the fact it posted). The output root is created even
  on refusal.
- The publish version stamp is local wall-clock time (`0.1.1-dev.20261005150449` at 20:04 UTC), unlike the
  release id's UTC stamp.
- In the scratch clone `just` prints `wrkp just: … is not a registered project root; skipping`: no fact is posted
  there.
- `inspect-asp-release` reports `aspc-facade` and `raspd` with `embeddedIdentity: false`; `aspd`, `harness-broker`,
  `agent-harness` and `harness-broker-experimental` carry an embedded identity (2026-12-07).
- **Installed releases are reclaimed after activation** (feature 6), and only when HRC answers
  `GET /v1/broker-releases`. When HRC predates that route or doesn't answer in 10 s, that install removes nothing and
  the next answered one catches up: max3's activation of d4ee2111 timed out (2026-12-27T18:39Z) after 12 that reclaimed, while
  the same call took 0.6 s on 2026-12-28. So a system release can vanish while you use it: copy it into the scratch first.
- **In a scratch clone, `origin/main` is the checkout's local `main` branch**, not GitHub's. When the canonical
  checkout sits on another branch (`prae-rev1` for P-00919 on 2026-11-02) its local `main` lags, so a clone at its HEAD
  refuses `Canonical publication source <sha> is not contained by freshly fetched origin/main`, exit 1, even though
  GitHub `main` held that commit minutes later and `just install` activated it (10:04Z). Read that refusal as a clone
  artifact; `git checkout --detach origin/main` in the clone lists the 22 (`T-12323/07-releases/drive.txt`).

- The cardo pin in `crates/Cargo.toml` moves often (b167a182, lattice-v1.41 since 2026-12-21; v1.40 at 950cca92 before it. Cardo's history was
  rewritten for v1.41, so older pins name commits that no longer exist;
  wire protocol 3.12 since 45728064). max3's `~/.cargo/git` had it on 2026-12-28; a pass after a new pin may find it missing and need ssh to GitHub for the first
  build. Check with `ls -d ~/.cargo/git/checkouts/cardo-*/<rev7>` before the build.
- rbuild only mirrors a clone under `$HOME`; one under `/tmp` fails on build1 (`scripts/lib/scratch-release.ts#CLONE_ROOT`).
  The avs scratch root is under `$HOME`.
- The dirty-tree canonical-publish refusal is an uncaught throw: its last stderr line is the Bun version (`Bun v1.4.5 (macOS arm64)`),
  and the message `Canonical publication requires a clean source tree` sits in the stack excerpt above it, exit 1.

## Proven when

The dirty-tree and relative-root refusals exit 1 with their messages; inspect and install print `ok: true` with
matching `releaseId` and `sourceCommit` and every executable resolved inside the release, and a second install is a
no-op; the clone build prints a release whose `sourceCommit` is the clone's HEAD and whose `capabilities` include the
fixed-exec and `raspd.sole/v1` capabilities, its raspd names that commit, `conform-aspd` grades it green, and its retention line keeps the build plus the newest planted
releases and removes the oldest; the dev dry-run skips or lists every package, the canonical one lists 22 from the clone's `origin/main`
and refuses a dirty tree and a HEAD off it, semver lists 23, `check:packs` passes 15, and the clone stays
clean.

Driven 2026-12-28 on a scratch clone of 25aebfe8 (`main`; release asp-25aebfe891d1-20261228T092412Z-fa102e in 50 s with
both cargo binaries built on build1, three capabilities, 10 worker bindings, 3 alternatives; retention kept it, the 4
newest of 6 planted releases and a sleeper-held one, removed the oldest 2; a rebuild at 8b58d3cd in the same clone
recompiled raspd with that commit in 24 s; `conform-aspd` 9/9 on the build and on the deployed release;
`publish-dev-dry-run` listed 22 because `spaces-hrc-join-client` differs), system release asp-d4ee21115f48-… (T-17844):
`var/wrkq-artifacts/T-17844/07-releases/` `drive.txt`, `rb.err`, `rb2.err`, `conform.out`, `conform-deployed/`. Not driven: `just install` (operator-scale;
publishes, syncs hrc-runtime and activates the system aspd), rbuild's unreachable-host local fallback (a cold ~150 s
max3 cargo build; source `scripts/asp-release/compile.ts#buildNativeExecutable`), retention's failed-`ps` path (source,
`scripts/aspd-service/release-retention.ts#runningCommands`), a full canary build, a Windows release build or deploy, `publish-worktree-dry-run`, and any
non-dry-run publish.
