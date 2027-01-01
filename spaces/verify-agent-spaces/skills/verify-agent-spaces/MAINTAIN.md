# Maintain: the upkeep pass

The pass that keeps this skill true as agent-spaces changes. The agent-spaces resident files it on its upkeep
schedule tick (fitkit `verify-upkeep`) and dispatches clod to it; anyone can run it by hand the same way. It
follows Foundry's `verify-foundry` MAINTAIN.md.

**Edit scope:** this skill directory (`spaces/verify-agent-spaces/`). No product code. A product defect becomes an
agent-spaces task.

Use the newest `verify.upkeep` fact's `head` for **the last pass**.

```bash
prae project timeline agent-spaces --type verify.upkeep --order desc --limit 1 --json \
  | jq -r '.result.entries[0].projectEvent.attributes.head // empty'
```

If the timeline has no upkeep fact, use the skill's first commit (`git log --reverse --format=%H --
spaces/verify-agent-spaces | head -1`). Every "since the last pass" below means `<that sha>..HEAD`.

**Evidence** goes under the pass task's `artifact_dir` (`~/praesidium/var/wrkq-artifacts/<task>/`), laid out as
[SKILL.md](SKILL.md) "Evidence" says: `index/` (step 1), `sources/NN.md` (step 2), `plan.md` (step 3), one
`NN-<feature>/drive.txt` per feature (step 4), `live/` for the system reads, and `ship.txt` (step 6).

**No installs, no restarts.** The pass never runs `just install`, never activates, restarts, stops or supervises
the system aspd, and never overlays `~/.codex`. Remember that `asp` and `harness-broker` already run the
checkout's source, so a pass drives HEAD (plus anything other seats left unsaved); aspd stays on its release.

## 1. Index hygiene

`features/README.md` against `features/*.md`: every file is linked, every link resolves, and each row's summary still
names what the file covers. Every `asp` verb (`asp --help`), every operator-facing `harness-broker` verb (the `command
===` branches in `harness/harness-broker/src/cli.ts`; bare `harness-broker` prints only `run`, `capture` and
`submission` until T-10365 lands), every ASPC method (`ASPC_METHODS` in `contracts/aspc-protocol/src/types.ts`) and
every recipe whose name contains `aspd`, `raspd`, `asp-release`, `publish` or `overlay` (`just --summary`) must be named in a
feature file. The script that does this comparison is
`~/praesidium/var/wrkq-artifacts/T-16552/index/coverage.py <features dir>`, run from the checkout. Where one is
unmapped, map it in step 6. Write the comparison to `index/`.

## 2. Source reads, one per feature

For each feature file, read the code it names (and `git log <last pass>..HEAD -- <those paths>`) and answer: what
does the code do now, and which Sub-features, Gotchas or Proven-when lines are likely drift? Also flag behavior the
file doesn't state at all. Cite file:line. Fan these out as read-only subagents when the session can, or read them
one after another. Write one note per feature: `<artifact_dir>/sources/NN.md`.

## 3. Reconcile

Merge the source notes into a plan that drives every feature in as few setups as practical. The fastest base is the
last pass's replayable command files (`<last task>/NN-*/cmds*.txt` and the helpers beside them): copy them with
`cp -pR` (a plain read-and-write copy drops the helpers' exec bits and flattens `stage-timeout/` and `conform/`), repin
the release ids and task names, and give the replay loop absolute drive paths, since it runs each command from the
scratch project (T-17076). Delete the copied outputs first (`drive.txt`, `*.out`, `rb*.err`, generated JSON), so a leg that
didn't run can't show last pass's result (T-17844). Then: one `avs scratch up
--name <task>` serves features 1-3, 5 and 9; feature 6's isolated namespace and feature 7's clone live under the
same scratch root; features 4, 6 (system half) and 8 need no scratch. List each feature's drive and the suspected
drift and new behaviors it has to confirm or clear. Write it to `<artifact_dir>/plan.md`.

## 4. Live pass over every feature

Drive every feature (nine today) on every pass, even when no agent-spaces commit landed since the last pass: drift
also comes from what agent-spaces runs on (the harness binaries, HRC's state DB, `var/agents`), which the source
reads in step 2 don't see.

Run `avs doctor` first, and again after any surprise. Before the first `asp` call, `eval "$(avs env <task> --sh)"`
so `ASP_USAGE_METRICS_VAR_ROOT` points at the scratch, and prove it with one probe: a row with a unique
`ASP_PROJECT` lands in `<root>/metrics-var/state/agent-spaces/metrics/asp-cli-<day>.ndjson` and not in
`~/praesidium/var/state/agent-spaces/metrics/` (`live/metrics-isolation.txt`). Drive each feature's "Driving it" with `avs rec`, **and every
drift or new behavior step 2 flagged**. Features marked read-only get only reads. Check each result against "Proven
when". Count the features you drove to their Proven when (`driven`), and name any you couldn't drive with the
prerequisite that stopped you. Stop any scratch aspd (`just aspd-stop <root>/aspd-ns`), then `avs scratch down
<task>`.

## 5. Triage every failure

| Class | Meaning | Action |
| --- | --- | --- |
| Doc drift | The surface is right; the file is stale | Fix the feature file (Gotchas with date and evidence) |
| Harness gap | `avs` or this skill can't reach or observe it | Fix `avs` or SKILL.md |
| Product gap | The surface is wrong | File it under `agent-spaces/inbox` as below; never paper over it in the map |

File a product gap with `prae task create agent-spaces/inbox/<slug> --kind bug --title …`. The kind matters: a
scheduled job finds open faults by it and sends them to Mable to fix. Put the steps that reproduce the fault, and what
should happen instead, in the description. If it waits on other work, set it to blocked and say on what.

Search first with `prae task find --query … --state all`. Comment on an open task instead of filing again. Don't refile
a fault whose task was cancelled, unless the reason given there no longer holds; say in the feature file that it is
known and accepted. In particular, a fault that shows only when `asp run`, `asp build` or `asp install` is run by hand
is accepted: seats are compiled by raspd, and that TypeScript path is due for deletion.

## 6. Ship

Make at most one commit of the proven map and harness fixes, with each fix re-driven. Stage only paths under
`spaces/verify-agent-spaces/` through a private index (`GIT_INDEX_FILE=<tmp> git read-tree HEAD; git add <paths>;
git commit`), check `git log @{u}..HEAD` holds only your commit, and push it to the checkout's current branch (its
upstream; a campaign can move the canonical checkout off `main`, as `prae-rev1` did on 2026-11-02). Keep the commands and their
output in `ship.txt`. On the pass task, comment the outcome and coverage:

- `clean`: nothing changed;
- `changed`: the commit SHA and what moved;
- `blocked`: what stopped the pass and the task that tracks it.

Add `driven/features`, the evidence path, any product tasks filed, and a **source-only, undriven** list: each
finding from step 2 that went into the map without a drive behind it, with why it wasn't driven.

## 7. Post the fact

End every pass by posting `verify.upkeep`, including a blocked one, and including a pass that stopped early. Its
attributes and meanings are in the `consumes` block of fitkit's `verify-upkeep@3` definition. Read the installed
definition from `~/praesidium/foundry`.

```bash
foundry direct fitkit.definitions '{}' | jq '.result.checks[] | select(.check == "verify-upkeep")'
```

Post after the task comment so `occurred_at` records the pass's finish time. Set `task` to the pass's task ID,
`outcome` to `clean`, `changed`, or `blocked`, `features` to the number of feature files excluding `README.md`,
and `driven` to the number driven. The `task` attribute records the pass ID and the fact stays on the project
root timeline.

```bash
prae project fact post agent-spaces --type verify.upkeep --action-id "verify-upkeep:${task}" \
  --summary "verify-agent-spaces upkeep ${task}: $outcome" \
  --attr "outcome=$outcome" --attr "features=$features" --attr "driven=$driven" \
  --attr "head=$(git rev-parse HEAD)" --attr "task=$task" --json
```

Use `.result.uuid` from the successful post as `fact_uuid` and read back the type and attributes.

```bash
prae project fact get "$fact_uuid" --json
```

Repeating the same post with the same action ID returns the original UUID. After readback, complete the task
(or leave it open only when it is blocked, and say on what).
