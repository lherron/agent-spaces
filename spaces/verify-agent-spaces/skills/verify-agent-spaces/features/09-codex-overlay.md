# 9. The Codex and Claude Desktop overlays

`just overlay-codex` materializes an agent (default `stella`, the Codex desktop agent) and overlays it onto a Codex
home: a managed block in `AGENTS.md`, managed skills under `skills/`, and, with `--install-hooks`, the Praesidium
hook entries in `config.toml` and `hooks.json`. Code: `scripts/sync-agent-to-codex-default.ts`,
`scripts/codex-default-overlay/` (`hooks-config.ts`). Repo notes: `AGENTS.md` "Codex Overlay".

`just overlay-claude [--to <copy of a Claude home>]` (8036e09a) is its Claude Desktop sibling: it adds the gated Vega
participant hooks to a Claude home (default `~/.claude`) so a Claude Desktop session joins HRC through
`harness-broker desktop-join --harness claude-desktop` (feature 8). Code: `scripts/overlay-claude.ts`,
`scripts/claude-desktop-overlay/{join.sh,join.ts}`. Doc: `docs/claude-desktop-join.md`.

## Sub-features

- Options: `--agent`, `--to <codex home>` (default `~/.codex`), `--asp-home`, `--agents-root`, `--project-root`,
  `--fetch`, `--install-hooks`, `--apply`, `--json`. Without `--apply` it only plans.
- The plan (`--json`): `applied`, and `plan.{agentId, agentRoot, codexHome, aspHome, projectId, taskId,
  targetName, refs, materializedHome, agents, skills, hooks, staleManagedSkills, retire, priming, warnings}`.
  `agents.action` is `create|update|unchanged`; each skill is `copy|update`, or `skip-dirty-managed` /
  `skip-collision` with a warning.
- Invariants: `projectId=praesidium`, `taskId=primary`, `runMode=query`; markerless skill collisions warn and
  skip; managed skills are overwritten only while their marker hash matches, so a local edit survives `--apply` (both
  guards driven 2026-12-21, `T-17076/09-codex-overlay/drive.txt`); a previous agent's managed block and
  skills are retired (planning `--agent clod` over a stella home lists `plan.retire.agents: ["stella"]` and stella's
  manifest, 2026-11-23). A profile with a retired key refuses the plan: a scratch `--agents-root` copy of stella with
  `claims_task = true` gives `Invalid agent-profile.toml: /claims_task: unknown property "claims_task"`, exit 1
  (T-14373; 2026-11-23, `T-14445/09-codex-overlay/drive.txt`).
- The overlay drops a profile's `[priming_append_by_project] praesidium` text, although it pins that project (product gap
  T-16555, open; no live profile has the table, 2026-12-21).
- The overlay materializes with the in-process TS compiler, not raspd (`paths` usage rows in the scratch metrics root);
  it needs a new materializer before the TS compiler is deleted (ASP sole-compiler rulings, source).
- `just overlay-codex [args]` is `--install-hooks --apply` against `~/.codex`, with any extra arguments forwarded
  (`just -n overlay-codex --to <x> --asp-home <h>` prints the command without running it).
- `overlay-claude` appends one managed hook group to `settings.json` for `SessionStart`, `UserPromptSubmit`, `Stop` and
  `Notification`, edited in place so the rest of the file stays byte-for-byte (a user's own `Stop` group stays first),
  bundles `join.ts` with Bun into `<home>/hrc-desktop-hook/join.mjs` and copies `join.sh` (both mode 600), atomic
  temp-and-rename with a changed-during-overlay guard. It prints `Claude Desktop overlay updated|unchanged in <home>`;
  any argument other than `--to <dir>` prints `Usage: just overlay-claude [--to <copy-of-claude-home>]`, exit 1
  (2026-11-30, `T-14890/09-codex-overlay/drive.txt`).
- The managed hook command exits 0 at once inside any HRC-brokered process (`HARNESS_BROKER_INVOCATION_ID`,
  `_RUNTIME_ID` or `_CALLBACK_SOCKET` set) or when `$HOME/.claude/hrc-desktop-hook/join.sh` is missing; `join.sh`
  exits 0 on any `HARNESS_BROKER_*` variable, even an empty one, and runs `join.mjs` only for a `claude-desktop` entrypoint in `~/.claude/sessions/<PPID|CLAUDE_PID>.json` (macOS
  `plutil`, Node), and `join.mjs` spawns the active release's **`libexec/harness-broker`** `desktop-join --harness
  claude-desktop` (the Codex hook spawns the release's top-level launcher instead). SessionStart also returns the session
  instructions and a `## Join report`. Under a scratch `HOME` it logs `active-release-unavailable` and starts no joiner;
  drive it with `env -i`, because `ASPD_ACTIVE_JSON` would override the scratch `HOME` and start a real one (2026-12-14).

## How to get to it

A scratch Codex home and the scratch ASP_HOME: `--to <scratch>/codex-home --asp-home <scratch>/asp-home`. Never the
recipe or `~/.codex` in a drive: that rewrites the real desktop agent's home. For the Claude overlay, a scratch
`<scratch>/chome/.claude` with a seeded `settings.json`, through `bun scripts/overlay-claude.ts --to …`; never the bare
recipe, which writes `~/.claude`. The installed hook command hard-codes `$HOME/.claude/…`, so run it with
`HOME=<scratch>/chome`.

## Driving it

```bash
cd ~/praesidium/agent-spaces
X=<scratch>/codex-home; H=<scratch>/asp-home; mkdir -p $X
bun scripts/sync-agent-to-codex-default.ts --to $X --asp-home $H --json            # plan; applied false
find $X                                                                              # still empty
bun scripts/sync-agent-to-codex-default.ts --to $X --asp-home $H --install-hooks --apply --json
ls -A $X; ls $X/skills | wc -l; grep -c trusted_hash $X/config.toml               # .asp-agent-sync, AGENTS.md, config.toml, hooks.json, skills; = planned skills (31 on 2026-12-07); 5
ls $X/.asp-agent-sync                     # desktop-registration-discovery.mjs, desktop-turn-steer.mjs, pre-tool-use-praesidium-env.mjs, stella.json
bun scripts/sync-agent-to-codex-default.ts --to $X --asp-home $H --install-hooks --json   # agents unchanged; plan.hooks *Action all unchanged
M=<plan.materializedHome>; grep -c pkill-guard $M/hooks.json $X/hooks.json        # 1 and 0: T-11380
bun scripts/sync-agent-to-codex-default.ts --to $X --bogus                          # Unknown option: --bogus, exit 1
C=<scratch>/chome/.claude; mkdir -p $C; printf '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo mine"}]}]}}\n' > $C/settings.json
bun scripts/overlay-claude.ts --to $C                                                # updated; again: unchanged
jq '.hooks|map_values(length)' $C/settings.json; ls -l $C/hrc-desktop-hook           # 4 events (Stop 2, yours first); join.mjs, join.sh 0600
HOME=<scratch>/chome HARNESS_BROKER_RUNTIME_ID=x sh -c "<the managed command>"       # exit 0, nothing written
env -u CLAUDE_PID HOME=<scratch>/chome sh $C/hrc-desktop-hook/join.sh </dev/null     # exit 0, no hrc-desktop/ dir
bun scripts/overlay-claude.ts --bogus                                                # usage, exit 1
stat -f %m ~/.claude/settings.json ~/.codex/config.toml                              # unchanged across the drive
```

## Gotchas

- A replan of an unchanged home reports `agents: unchanged` but every skill as `update`: skills have no
  `unchanged` action, so the plan shows a local edit (`skip-dirty-managed`) but not source drift. Compare files instead (2026-10-05,
  `T-10300/09-codex-overlay/drive.txt`). The hooks plan does: `hooksAction`, `configAction`, `scriptAction`,
    `discoveryScriptAction` and `steerScriptAction` all read `unchanged` on a replan (2026-12-28). On
  2026-11-02 the first replan right after the apply read `agents: update`, and the three after it read `unchanged`
  with no `var/agents` change in between. Cause not found, so rerun a replan before reading `update` as drift
  (`T-12323/09-codex-overlay/drive.txt`).
- **Space hooks don't reach the overlaid home** (product gap T-11380): stella composes `praesidium-defaults`, whose
  codex `pkill-guard` pre_tool_use hook is in the materialized home (`space-hooks/praesidium-defaults/`, 1 entry in
    its `hooks.json`), but the overlay writes `hooks.json` from its own three scripts only: 0 entries, no `space-hooks/`
  (2026-10-19, `T-11375/09-codex-overlay/drive.txt`; again 2026-12-28).
- `--asp-home` and `--agents-root` default to env `ASP_HOME`/`ASP_AGENTS_ROOT`, which a seat exports: drop
  `--asp-home` and the plan materializes into the seat's real ASP_HOME (source, `scripts/sync-agent-to-codex-default.ts#parseArgs`;
  both variables are set in a clod seat). The script writes usage `paths` rows like `asp` does; export the
  scratch `ASP_USAGE_METRICS_VAR_ROOT` (`avs env`) first.
- The plan materializes the agent under `--asp-home` even without `--apply` (`codex-homes/praesidium_codex-default-
  <agent>/…`); a dry run is not write-free for ASP_HOME, only for the Codex home.
- The skill count (22 for stella on 2026-11-16, 29 on 2026-11-30, 31 on 2026-12-07 and every pass since, to 2026-12-28) follows stella's content in `var/agents`, not
  the code; check "one directory per planned skill", not the number.
- The three hook scripts and the agent's manifest live in `$X/.asp-agent-sync/`. The discovery hook reads
  `~/praesidium/var/aspd/service/active.json` when it runs and spawns that release's `harness-broker`, so an aspd
    activation changes the broker a desktop conversation joins without re-running the overlay (source,
  `scripts/codex-default-overlay/constants.ts`; `ASPD_ACTIVE_JSON` overrides). On 2026-12-28 that is
  `asp-d4ee21115f48-…/harness-broker` (executable; `release.json` releaseId matches), the launcher over
  `libexec/harness-broker`, not a `bin/` copy (feature 6).
- **The steer hook (7293ca2f)** delivers a message into a running desktop turn. `desktop-turn-steer.mjs` is registered on
  `PostToolUse` (with `additionalContextLimit: 0`, so Codex doesn't cut the text) and `Stop`. It connects to
  `$CODEX_HOME/hrc-desktop/<session_id>/steer.sock`, sends the event name, session and turn ids and no tool input, and
  turns a `{"text": …}` answer into `additionalContext` on PostToolUse or `{"decision":"block","reason":…}` on Stop. No
  socket or another event: silent at once; a server that never answers: silent after 2 s; always exit 0. Drive it with a
  short `CODEX_HOME` under `/tmp` (socket path limit) and a stub server (2026-12-28, `T-17844/09-codex-overlay/drive.txt`).
  `just overlay-codex` installs it, `just install` doesn't, and an open thread gets it when the app next loads it (doc
  `docs/codex-desktop-join.md`).
- **The PreToolUse hook injects `prae` (28cd0cd0).** A command that names `prae`, `asp`, `wrkq`, `wrkc`, `wrkf`, `wrkp`,
  `hrc`, `hrcchat` or `acp` as a whole word anywhere (a7753866: a loop body, `$(…)`, `timeout 5 prae`, even `echo hrc`;
  not `hrc-runtime`) gets an `export` line carrying `ASP_AGENT_ID`, `ASP_HOME`, `ASP_PROJECT`, `ASP_TASK_ID`,
  `ASP_SCOPE_REF`, the thread's `HRC_SESSION_REF` and, once registered, `ASP_HANDLE`. In a thread whose scope cache has a
  `scopeRef`, every other Bash command (`ls`, `ls -la hrc-runtime`) gets `export ASP_HANDLE='<agent>@<project>:<task>'`
  with `permissionDecision: "allow"` (108ddb80, 3982e0c4; Codex drops `updatedInput` without allow); with no cache those
  are untouched (2026-12-21, `T-17076/09-codex-overlay/drive.txt`). It adds `HRC_RUNTIME_ID='<id>'` only
  while `$CODEX_HOME/hrc-desktop/<thread>/join.json` says `phase: "joined"` and the thread's scope cache exists. It reads `CODEX_HOME` and
  `HRC_DESKTOP_CACHE_DIR` (the per-thread scope cache, `<thread>.json`) when it runs, so point both at the scratch to
  drive it (2026-11-16, `T-13644/09-codex-overlay/drive.txt`).
- The managed `AGENTS.md` embeds no static ScopeRef: its Runtime scope section says to run `asp self inspect`.
- Source edits go under `~/praesidium/var/agents/`; the overlay only renders. Don't edit the Codex home's files.

## Proven when

The plan run leaves the Codex home empty; the apply run creates `AGENTS.md`, `config.toml` with `hooks = true` and
five `hooks.state` entries, `hooks.json`, and one directory per planned skill; the replan reports `agents:
unchanged` and every hooks action `unchanged`; `plan.priming.text` names stella; the PreToolUse hook exports
`HRC_RUNTIME_ID` for `prae` only once the thread is joined, and `ASP_HANDLE` on any command only in a registered thread;
the steer hook relays a stub socket's text on PostToolUse and Stop and stays silent without one. The Claude overlay on a scratch home reports `updated`
then `unchanged`, leaves 4 hook events with the user's own group first and the two hook files at 0600, its gated
command and `join.sh` exit 0 without writing state, `--bogus` refuses, and `~/.claude/settings.json` keeps its mtime.

Driven 2026-12-28 on scratch `t-17844` against checkout 25aebfe8 (T-17844):
`var/wrkq-artifacts/T-17844/09-codex-overlay/drive.txt` (`~/.codex` and `~/.claude/settings.json` mtimes unchanged
across it; T-11380 reproduces; retired-key refusal and both skill guards driven; 31 skills; `overlay-claude` and its
SessionStart hook on a scratch Claude home). Source only: `overlay-claude`'s changed-during-overlay
guard, its Stop mail gate and ended-session sweep, and a real Claude Desktop join or Codex
Desktop steer (each needs a desktop session).
