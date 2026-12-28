# 2. Install and materialization

`asp install` resolves every target in `project-agents.toml`, writes `asp-lock.json` beside it, and materializes one
bundle per target and harness under `ASP_HOME/codex-homes/<projectId>_<target>/bundles/.versions/<hash>/<target>/
<harness>/`. The other verbs edit the targets file or the lock and reinstall. Code: `apps/cli/src/commands/{install,
build,gc,init,add,remove,upgrade}.ts`, materialization in `core/config/src/orchestration/{install,materialize-target,
plugin-artifacts,build}.ts` and `core/config/src/materializer/`, harness layouts in `drivers/harness-*`. Doc:
`docs/materialization-install-flow.md`.

## Sub-features

- `asp install [--targets …] [--harness h] [--update] [--refresh] [--no-fetch]`: lock plus bundles; prints per-target plugin
  count and the run line. The default harness is `agent-harness` (pi layout: `<bundle>/pi/skills/…`); `--harness
  claude` lays out `<bundle>/claude/plugins/NNN-<space>/…` plus `settings.json`, which always carries
  `idleCompaction: false`, `skipDangerousModePermissionPrompt: true`, `promptSuggestionEnabled: false`,
  `awaySummaryEnabled: false`, `tui: "fullscreen"`, `askUserQuestionTimeout: "60s"` and a `statusLine`,
  plus an `env` block when a composed space sets one (`CLAUDE_CODE_AUTO_COMPACT_WINDOW` from `defaults`, 2026-12-07). A space whose
  `[harness] supports` omits the harness is skipped silently (`defaults` supports claude and agent-harness only, so
  a codex or muse bundle of `demo` holds `avs-probe` alone). Each bundle's `.asp-materialized.json` names the
  `materializerVersion` (`target-materializer-v9-codex-skill-descriptions` on 2026-12-25); a version bump
  rematerializes every bundle once. Install prunes old bundle versions itself (keeps 3, 15 min).
- `--harness` accepts nine ids (`--help` still lists four): `claude-hrcpty` and `codex-hrcpty` lay out
  `<bundle>/<target>/claude-hrcpty|codex-hrcpty/` with the base adapter's content, but the `[harness] supports`
  filter is an exact match (`core/config/src/orchestration/plugin-artifacts.ts#materializeSpaceEntry`) and no space lists an hrcpty id, so every
  `supports`-declaring space is dropped: the scratch `demo` claude-hrcpty bundle holds `000-avs-demo` only, against
  `000-avs-demo 001-defaults` for claude (product gap T-12329). HRC compiles materialize hrcpty seats as `claude`/`codex`
  (live clod and smokey bundles), so this hits only the direct CLI (2026-11-02, `T-12323/02-install-build/drive.txt`).
  Five shared spaces gate on `supports` (2026-12-28): `defaults`, `lean-claude` and `handoff-hint` (claude, agent-harness),
  `prae-only` and `seat-asks` (claude, codex, agent-harness), so a direct hrcpty install drops every one a target composes.
- `--harness antigravity-hrcpty` (e5b290be) and `antigravity` (47b7dd0b) are accepted but the TS compiler refuses them: `✘ unsupported_harness:
  Antigravity compilation requires raspd.`, exit 1, nothing written (2026-11-23, `T-14445/02-install-build/drive.txt`).
  `muse-hrcpty` (6f21b91b) refuses the same way, `Muse hrcpty compilation requires raspd.` (2026-12-28).
  Only raspd compiles Antigravity seats, into `ASP_HOME/antigravity-bundles/` and `antigravity-homes/`, not
  `codex-homes/`. raspd filters `supports` on the exact id, so neon's bundles carry neither `defaults` (supports claude,
  agent-harness) nor `prae-only` (claude, codex, agent-harness) (read-only, source note `T-14445/sources/02.md`). neon's
  newest bundle on 2026-12-14 holds `chrome-devtools`, `console-defaults`, `praesidium-broker`, `praesidium-defaults` and
  `worker-defaults` (`T-16552/02-install-build/drive.txt`).
- **Muse seats are raspd's too (6f21b91b).** A bundle is `ASP_HOME/muse-bundles/<seat key>/bundles/.versions/<v>/<agent>/muse/`
  (`mcp_servers.json`, `space-hooks.json`, `owned/skills/`), and the seat's home `ASP_HOME/muse-homes/<seat key>/` links
  `config/muse/auth.json` to the operator's. `data/muse/feature-config` is a link (d7febd90) and `contributor_mode_enabled`
  true (d4ee2111) only in homes compiled since: 4 and 3 of 8 on 2026-12-28 (read-only, `T-17844/02-install-build/drive.txt`).
  `asp gc` walks `codex-homes` only (source, `core/config/src/store/gc.ts`).
- **Codex home directories are ordinary (2f89f787).** `skills`, `prompts` and `space-hooks` in a runtime home are real
  directories updated in place, no longer links into versioned copies; an old linked home converts once at its next launch and
  keeps `skills/.system`, its old version directory stays, and an edited skill lands in the same directory (2026-12-28,
  scratch, `T-17844/02-install-build/drive.txt`). On that day 164 live homes were converted and 164 still linked. Every Codex
  `config.toml` also gets `features.omit_skill_descriptions = false` (266aae81) unless a profile sets it.
- Plain `install` reuses the existing lock's selector graph (T-11963); only `asp upgrade` (`--update` without ids)
  re-resolves. It validates the lock first: a reordered `loadOrder` refuses `Inconsistent lock load order for target
  demo; run a full update`, exit 1. A partial install (`--targets`, add, remove, run) that would change a shared space
  refuses `Partial install changes shared space …`.
- `asp build [target] --harness h --output <dir>`: materializes without launching; plugin dirs live in
  `ASP_HOME/cache/<hash>`, `--output` gets `settings.json`. With no lock it installs first and warns `[W101] Lock file
  was missing and has been auto-generated`; `--no-install` refuses instead: `No lock file found. Run install first or
  set autoInstall: true`, exit 1 (2026-11-23, `T-14445/02-install-build/drive.txt`).
- `asp gc [--dry-run] [--project-only]` prints the project and global root locks and prunes stale bundle versions
  (keep 3, 15 min). Snapshots and cache entries are kept unless `--project-only` is set. An unreadable or unparseable
  root lock refuses the run.
- `asp gc --scope-roots [--dry-run] [--json] [--approved-plan FILE] [--min-age-days N]` maintains Codex
  homes. Old unreachable homes are archived and verified before retirement, while reachable and ambiguous homes
  are kept. A home is judged by its `.asp-runtime.json`; without one it reads `ambiguous` and stays. `--json` decisions
  carry `reason` (`reachable`, `ambiguous`, `live`, `age`, `unknown_project`, …) and `retire`. The archive lands in
  `<ASP_HOME>/codex-home-archive` (mode 700) with a hashed `manifest.json`. `--project-only` with it, `--json` without
  it, and an `--approved-plan` from another ASP_HOME each refuse, exit 1 (2026-12-07,
  `T-15950/02-install-build/cmds-new.txt`, planted homes). Closed oversized log families can rotate in place and matching closed cache files can share APFS
  blocks. For reachability rules, per-home output and the daily launch job, see [Codex home maintenance](../../../../../docs/codex-home-maintenance.md).
- `asp init [-t name] [--force]`: a new `project-agents.toml` with one target composing `space:defaults@dev`. Beside a
  legacy `asp-targets.toml` it refuses (`Use --force to overwrite`, exit 1), and `--force` overwrites the legacy file.
  `add` and `remove` edit the legacy file in place too; nothing migrates it (2026-12-14, `T-16552/02-install-build/drive.txt`).
- `asp add <ref> --target t [--no-install]` / `asp remove <id> --target t [--no-install]`: edit only the target's
  compose list (comments kept), then install that target; other targets keep their lock entries. `add` validates
  and resolves the ref before writing: a malformed ref refuses `Invalid space reference` (exit 2), a missing space
  `Space manifest not found` (exit 1), file unchanged either way; an exact duplicate prints `already in target`,
  exit 0. `remove` matches the exact ref or a bare id against any ref form and removes every match; no match is
  `not found in target`, exit 1; removing the last space refuses `Cannot remove last space from target`, exit 1.
  An unknown target is exit 2 from `add` and exit 1 from `remove`. Both reinstall with the default harness only.
- `asp upgrade [spaceIds…] [--target t]`: re-resolve selectors and rewrite the lock (all targets and spaces by
  default).

## How to get to it

`avs scratch up --name <task>`, then from `<project>` with `ASP_HOME=<asp_home>` (and the scratch
`ASP_USAGE_METRICS_VAR_ROOT` that `avs env` exports). Nothing here touches the canonical project or the shared
ASP_HOME (`~/praesidium/var/spaces-repo`) as long as `ASP_HOME` is set, with one exception: `install` (without
`--no-fetch`), `upgrade`, the reinstall of `add`/`remove`, and `build` when it auto-installs a missing lock run `git fetch origin --all` in the shared spaces root
`~/praesidium/var/agents` (`core/config/src/orchestration/install.ts#ensureRegistry`; `apps/cli/src/commands/add.ts#registerAddCommand`, `apps/cli/src/commands/remove.ts#registerRemoveCommand` and
`upgrade` have no `--no-fetch`). Use `install --no-fetch`, `add`/`remove --no-install` followed by `install
--no-fetch`, and `ASP_AGENTS_ROOT=<root>/agents-clone` for `asp upgrade` and the no-lock `build`, with `git clone ~/praesidium/var/agents
<root>/agents-clone` (the fetch then lands in the clone). Other seats fetch the shared root on their own (09:33Z and
09:45Z on 2026-11-02), so prove "my drive didn't fetch" with readings that bracket each leg
(`T-12323/live/fetch-head.txt`).

## Driving it

```bash
cd $AVS_PROJECT
asp install --no-fetch                        # 2 targets; lock written
grep -rl AVS-PROBE-MARKER $ASP_HOME           # pi/skills/avs-probe/SKILL.md per target
asp install --no-fetch --harness claude       # demo: 2 plugins; local-only: 1 plugin
asp install --no-fetch --harness claude-hrcpty   # demo: 000-avs-demo only (T-12329)
asp build local-only --harness claude --output <root>/build-out
asp gc --dry-run
asp add space:project:avs-extra --target local-only --no-install   # space missing: exit 1, project-agents.toml unchanged
asp add 'not a ref!!' --target local-only                   # Invalid space reference, exit 2, unchanged (shasum)
mkdir -p spaces/avs-extra && printf '…space.toml…'          # create it, add again: added, reinstalls
asp remove nope --target local-only                         # "not found in target", exit 1
asp add space:project:avs-extra --target local-only        # again: already in target, exit 0
asp remove avs-extra --target local-only                    # bare id matches space:project:avs-extra; reinstalls
asp add space:project:avs-extra --target local-only --no-install   # edits the file only
python3 -c "import json;print(sorted(json.load(open('asp-lock.json'))['targets']))"   # still ['demo', 'local-only']
ASP_AGENTS_ROOT=<root>/agents-clone asp upgrade             # Targets updated: demo, local-only (fetches the clone)
mkdir <root>/init-probe && cd <root>/init-probe && asp init && cat project-agents.toml   # next steps: asp run dev
```

## Gotchas

- The install summary for agent-harness says `0 plugins` and prints flags without values (`--extension`,
  `--skill`, `--session-id`); the bundle still holds the skills and `asp run --dry-run` prints the full argv.
- **`asp gc` roots** (fixed T-11376): gc reads `<project>/asp-lock.json` and `ASP_HOME/global-lock.json` and prints
  both under `Roots:`. Before the fix it read the project directory, swallowed `EISDIR`, and `Cache entries removed: 1`
  after a `build --output` was that bug. It now keeps every snapshot and cache entry unless `--project-only`, so
  `Cache entries removed: 0` is expected either way on this drive. Never run a real `asp gc --scope-roots` against
  a shared ASP_HOME; that is Mable's call. Use the dry run (`T-11376/c1-*.sh`..`c5-*`).
- **`asp build` writes empty plugins for project spaces** (product gap T-11377): it reads them from store snapshots
  that install never makes, so the cache dir holds only `.asp-cache.json` and `.claude-plugin/plugin.json`, and
  `--output/settings.json` is `{}`. `@dev` spaces build complete. Check plugin content, not that the file exists
  (2026-10-19, `T-11375/02-install-build/drive.txt`; unchanged 2026-11-02).
- The project id in bundle paths and `ASP_PROJECT` is the project directory's basename (`project` on a scratch).
- **Install halts only on E208.** After populating the store, install lints and stops on `E208` alone (a SKILL.md with
  no frontmatter): `✘ Skill lint errors found:` then the `[E208]` row, exit 1, lock unchanged. A W204 `hooks/` dir and
  other error-severity rows install with exit 0 (`core/config/src/orchestration/install.ts#install`; 2026-11-30,
  scratch copy, `T-14890/02-install-build/drive.txt`).
- **`install --asp-home` also creates `$HOME/.asp`** (product gap T-13647, same shape as doctor's T-11378): with
  `ASP_HOME` unset, bundles land in the flag dir but `cache projects repo snapshots sources tmp` appear under
  `$HOME/.asp` (`core/config/src/orchestration/install.ts#ensureRegistry` calls `ensureAspHome()` with no argument). Drive with `env -u ASP_HOME HOME=<tmp>`
  (2026-11-16, `T-13644/02-install-build/drive.txt`).

- **A Codex bundle keeps the default model it was built with** (product gap T-16554). The default (`gpt-6.1-terra` since
  2c135c59, `gpt-5.6-terra` before) goes into `codex.home/config.toml` but not into the bundle fingerprint
  (`core/config/src/orchestration/materialize-target.ts#computeTargetFingerprint`). The gap is hidden since 266aae81 bumped
  the materializer version, which is in the fingerprint: a bundle from 2c135c59~1 now gets a `gpt-6.1-terra` successor at
  the next install from HEAD (2026-12-28, `T-17844/02-install-build/drive.txt`). The next default change brings it back. It matters
  only for a direct launch with no model, which passes no `--model`; HRC passes it.

## Proven when

`asp install` writes a lock naming both targets and the probe skill appears in each harness layout; the claude
`settings.json` has `idleCompaction: false`; `build --output` writes `settings.json` (and, until T-11377, empty
project-space plugins); `gc --dry-run` deletes nothing and prints both locks under `Roots:`, a broken lock refuses
it, and `--scope-roots` keeps reachable homes and verifies archives before retiring unreachable ones. `upgrade` updates
both targets. The add/remove legs keep the other target locked, leave the file unchanged on failure and keep its comments.

Driven 2026-12-28 on scratch `t-17844` against checkout 25aebfe8 (T-17844; the T-17076 commands gave the same results,
helios's raspd-built Antigravity bundle composes the same five spaces as neon's, and a muse bundle bakes no model):
`var/wrkq-artifacts/T-17844/02-install-build/drive.txt` (every T-17076 leg rerun; T-11377, T-12329 and T-13647
reproduce; scope-root maintenance on planted homes retired the one old unreachable home, verified its archive and kept
the reachable, young, open and ambiguous ones; the no-lock `build` fetched the agents clone, not the shared root; new: the
legacy-manifest and default-model legs). Source only: the `add`/`remove`
reinstall fetch (driven with `--no-install` to keep the shared root unwritten), the bundle prune constants
(`core/config/src/store/gc.ts#DEFAULT_BUNDLE_VERSION_RETAIN_RECENT` and
`core/config/src/store/gc.ts#DEFAULT_BUNDLE_VERSION_MIN_AGE_MS`: keep 3, 15 min), and scope-root log rotation and APFS
cloning (need a closed log family over 64 MiB and matching cache files).
