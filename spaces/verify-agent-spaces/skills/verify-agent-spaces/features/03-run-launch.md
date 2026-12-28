# 3. Run and launch

`asp run <target>` materializes a target and execs the harness with the bundle's argv and environment. `asp agent
<scope> <mode>` does the same from a placement scope and an agent profile; `asp gui <agent>` opens Codex.app on an
agent's Codex home. Each takes `--dry-run` or `--print-command`. Code: `apps/cli/src/commands/run.ts`,
`apps/cli/src/commands/agent/`, `apps/cli/src/commands/gui.ts`; harness argv in `drivers/harness-{claude,codex,
muse,pi}`. Repo notes: `docs/closeout-evidence.md#cli-dry-run-smoke`.

## Sub-features

- `asp run <target|space ref|path> [prompt] --harness agent-harness|claude|claude-hrcpty|codex|codex-hrcpty|antigravity-hrcpty|antigravity|muse-hrcpty|muse`
  (`--help` still lists four), plus `--model`,
  `--model-reasoning-effort`, `--permission-mode`, `--yolo`, `--inherit-*`, `--no-refresh`, `--no-interactive`,
  and the rest of `asp run --help` (`--resume`, `--remote-control`, `--name-prefix`, `--settings`, `--extra-args`,
  `--debug`, `--page-prompts`). Claude gets `--effort <e>` from `--model-reasoning-effort`; codex gets
  `-c 'model_reasoning_effort="<e>"'`, also from the profile.
- `--dry-run` prints the assembled system prompt (for profiled agents) and `── command ──` with the env prefix and
  argv; `--print-command` prints only the command (for agent-harness, a bare `agent-harness tui …` line).
- Claude argv always has `--chrome` (a profile's `[provisioning.claude] args` follow it, so clod's carries `--no-chrome`
  after it, 2026-12-28), and `--disallowedTools AskUserQuestion` unless the profile or target sets
  `[claude] ask_user_question = true` (`drivers/harness-claude/src/adapters/claude-adapter.ts#ClaudeAdapter.buildRunArgs`; every profile that sets it, heather, mable, rector and vesta, sets
  `false` on 2026-11-16; a scratch target with `true` drops the deny, `T-12763/03-run-launch/drive.txt`); a yolo profile adds
  `--dangerously-skip-permissions --permission-mode bypassPermissions`. Codex argv has `--enable goals` and
  `--dangerously-bypass-hook-trust`; a codex home of a target composing `praesidium-defaults` carries the
  `pkill-guard` space hook (`space-hooks/praesidium-defaults/`, `hooks.json`, `space-hooks.json`).
- `asp agent <agent@project:task|agent:… ScopeRef> <query|heartbeat|task|maintenance|resolve> [prompt]`: profile-
  driven launch with `--harness`, `--model`, `--project-root`, `--prompt-file`, `--continue-*`.
  `resolve` prints the placement and resolved bundle (instructions, spaces) without argv; `query` without a prompt
  refuses `Prompt required`, exit 1.
- The hrcpty ids launch directly with the base harness's argv (hrcpty hosting exists only in HRC/aspd broker plans):
  `claude-hrcpty` prints the `claude` argv with a `.../claude-hrcpty/` bundle and keeps the profile model (`asp run
  clod --harness claude-hrcpty` has clod's `--model opus`). Two divergences from the base harness (product gap
  T-12329): a profile or target whose harness is hrcpty loses every `supports`-gated space (`asp run clod`, profile
  `claude-hrcpty`, gets 5 plugins without `defaults`, `prae-only`, `seat-asks` and `lean-claude`; `--harness claude` gets 9 on
  2026-12-28), and `codex-hrcpty` sets `CODEX_HOME` to the immutable bundle template
  `<bundle>/codex-hrcpty/codex.home` instead of the per-project runtime home `codex-homes/<project>_<target>`
  (2026-11-02, `T-12323/03-run-launch/drive.txt`).
- `antigravity-hrcpty` (e5b290be) and `antigravity` (47b7dd0b) have no direct launch: `asp run <target> --harness antigravity-hrcpty --dry-run`
  refuses `unsupported_harness: Antigravity compilation requires raspd.` and `asp agent neon@…` (an Antigravity profile)
  refuses `Harness "antigravity-hrcpty" has no direct foreground process implementation; use hosted v2 compilation
  instead.`, both exit 1. Only HRC/raspd launch agy (2026-12-07, `T-15950/03-run-launch/drive.txt`); the second Antigravity
  profile, `helios` (model `helium`), refuses the same way (2026-12-21, `T-17076/03-run-launch/drive.txt`).
- `muse-hrcpty` (6f21b91b) refuses on `asp run` too (`Muse hrcpty compilation requires raspd.`), but `asp agent` maps such a
  profile to plain `muse`: `asp agent muse@…` (model `wonder`) refuses `Model not supported for frontend muse-cli:
  muse-wonder-1.0`, exit 1, while `--model spark` prints a plain `muse` command (2026-12-28).
- Plain `muse` takes only `muse-spark-1.3` (or its family `spark`) since a916d384; `muse-spark-1.3-contributor` and the
  adapter's leftover `muse-spark-1.2` both refuse `Harness muse does not support model … from meta`, exit 1 (2026-12-28). **An
  interactive launch then drops the accepted `--model` and `--model-reasoning-effort`**: the argv is `muse --trust-workspace
  [prompt]`, while `--no-interactive` (`muse exec`) carries both (product gap T-17847, `drivers/harness-muse/src/adapters/muse-adapter.ts#buildInteractiveArgs`,
  `T-17844/03-run-launch/drive.txt`).
- Since T-14373 (574b8301) `asp agent … resolve --json` carries no `claimsTask`, and a profile that still sets
  `claims_task` refuses `/claims_task: unknown property "claims_task"`, exit 1 (scratch `--agent-root` copy of cody). `[placement]
  launch = "self-brokered"` refuses too since 10693958: `/placement/launch: must be "participant-only" when set`
  (2026-12-07).
- **Agent-local tools (abddce66 doc).** When `<agentRoot>/tools/bin` exists, a direct launch sets
  `ASP_AGENT_TOOLS_DIR`/`ASP_AGENT_TOOLS_BIN` and puts `tools/bin` first on `PATH`
  (`core/runtime/src/agent-local-runtime.ts#prepareAgentToolRuntime`); `--print-command` shows all three. No canonical agent has a
  `tools/bin` today; drive it on a scratch `ASP_AGENTS_ROOT` copy, which also moves the spaces root, so link
  `spaces/` in (2026-11-30, `T-14890/03-run-launch/drive.txt`).
- A compile request can carry the provision directive `tools = "none"` for a tool-free Claude launch; other harnesses
  refuse it (db16c59d, eb6813f0; source, `asp run` has no flag for it).
- Models follow the catalog: `gpt-6.1-terra` (e3bb1213) and `gpt-6.3-astra` (a8eeab1c) are accepted on codex,
  codex-hrcpty and agent-harness and refused on claude, `Harness claude does not support model gpt-6.1-terra from
  anthropic`, exit 1 (2026-11-30). Profiles now name version-free families (cdb37e3d), and the argv carries the concrete
  id: cody `astra` is `--model gpt-6.3-astra`, stella `sol` is `gpt-6.2-sol`, also on agent-harness. A target with no model
  gets no `--model`, so the bundle's `config.toml` decides (feature 2, T-16554) (2026-12-14, `T-16552/03-run-launch/drive.txt`).
- **Project priming (402c6bb5).** A profile's `[priming_append_by_project]` table appends its text for the exact project id
  (`core/config/src/core/merge/agent-project-merge.ts#resolveAgentPrimingPrompt`). `asp run cody` takes the project from the
  cwd and `asp agent cody@<project>:<task>` from the scope; a bare `asp agent cody` and `asp run … --resume` get no
  addition. A non-string value refuses `/priming_append_by_project/<project>: must be a string`, exit 1. No live profile uses
  it yet (2026-12-14, scratch agents clone).
- `asp gui <agent>`: `/usr/bin/open -n -a Codex` with `CODEX_HOME` and a per-agent Electron profile, for any agent
  (a claude-profiled `clod` opens Codex too).

## How to get to it

A scratch (`avs scratch up`, `asp install`) for plain targets; the canonical project (`cd ~/praesidium/agent-spaces`)
with a scratch `ASP_HOME` for agent targets, so bundles land in the scratch. A dry-run there still rewrites the
canonical `~/praesidium/agent-spaces/asp-lock.json` (gitignored) whenever the scratch bundle is missing
(`drivers/execution/src/run.ts#run`), and can add or drop targets (feature 1's lint count follows them). It is a write
outside the scratch; say so in the evidence. Never run without `--dry-run` or
`--print-command` in a drive: that launches a real harness.

## Driving it

```bash
cd $AVS_PROJECT
for h in claude claude-hrcpty codex codex-hrcpty muse; do asp run local-only --harness $h --dry-run; done   # codex-hrcpty: CODEX_HOME=<bundle template>
asp run local-only --dry-run                       # agent-harness refuses a profileless target, exit 1
cd ~/praesidium/agent-spaces
asp run stella --dry-run                           # system prompt block, then the codex argv (stella: codex, effort high)
asp run stella --harness agent-harness --yolo --dry-run  # refuses compiler-only option --yolo, exit 1
asp run stella --harness claude --model sonnet --print-command | tr ' ' '\n' | grep -c -- --effort   # 0 (T-11379)
asp run cody --print-command | tr ' ' '\n' | grep CODEX_HOME=   # codex-hrcpty profile: bundle template (T-12329)
asp agent cody@agent-spaces:avs-probe query 'hello' --print-command --project-root ~/praesidium/agent-spaces
asp agent cody@agent-spaces:avs-probe query 'hello' --harness claude --print-command …   # refuses: model astra
asp run clod --print-command | tr ' ' '\n' | grep -A1 -- '^--plugin-dir$'   # 5 plugins, no defaults (T-12329); --harness claude: 9
asp gui cody --print-command
```

## Gotchas

- `agent-harness` (the default) requires a validated agent profile: `asp run <plain target>` refuses `global, dev,
  and arbitrary project-space targets are unsupported`. Pass `--harness` for a scratch target (2026-10-05,
  `T-10300/03-run-launch/drive.txt`).
- A profile's harness wins over the default: `asp run stella --dry-run` prints a codex command. A target whose agent
  left var/agents falls back to the agent-harness default and refuses: since the 2026-11-22 archive (var/agents fdff852)
  canonical `asp run larry|curly --dry-run` refuse `agent-harness requires a validated agent profile`, and `asp run
  smokey` refuses `Space manifest not found: …/spaces/smokey/space.toml`, all exit 1 (product gap T-14446).
- `--harness claude` with a profile whose model is a GPT model refuses `Harness claude does not support model …`;
  pass `--model` too.
- The claude argv carries the priming prompt twice (`ASP_PRIMING_PROMPT` and the trailing positional) and the full
  system prompt inline: a profiled `--print-command` is tens of KB. Grep the drive, don't print it.
- agent-harness direct execution refuses compiler-only options (`--yolo`, `--permission-mode`, `--inherit-*`,
  `--no-refresh`, `--settings`, `--extra-args`, `--debug`, `--remote-control`, `--name-prefix`): `agent-harness
  direct execution does not support compiler-only option: --yolo`, exit 1 (`apps/cli/src/commands/run.ts#rejectDirectCompilerOptions`; `--yolo` and
  `--permission-mode` driven). They work with `--harness claude|codex|muse` (2026-10-19,
  `T-11375/03-run-launch/drive.txt`).
- A profile's `reasoning_effort` reaches a codex direct launch but not a Claude one (still so on 2026-11-23): `asp run stella --harness claude
  --model sonnet --print-command` has no `--effort` though stella says `high`; only the flag adds it (product gap
  T-11379; HRC compiles pass it). Assert the flag, not the profile (2026-10-19, `T-11375/03-run-launch/drive.txt`).
- An agent-harness dry-run prints `Dry run - direct agent-harness launch:` and an `agent-harness tui …` line, not
  `── command ──`; grep for the right marker per harness.
- `asp run` has no `--prompt` flag (the prompt is positional); `asp agent` has both.
- **Direct launch ignores `[placement] launch`.** `asp agent stella@… query hi --print-command` (`participant-only`)
  prints a codex argv, exit 0. Only the HRC compile and `asp agents inspect` refuse it (feature 4)
  (2026-11-16, `T-13644/03-run-launch/drive.txt`).
- **Prompt scope comes from the assigned scope (T-13112).** `asp agent cody@agent-spaces:<task> … --dry-run --json`
  renders `ScopeRef: agent:cody:project:agent-spaces`, while a bare `asp agent cody …` renders `ScopeRef:
  agent:cody` with `ASP_PROJECT` still `agent-spaces` from the project root. No literal `{{agentProjectScopeRef}}`
  survives in either (2026-11-23). `spec.env` carries the agent-scope contract's `AGENT_*` keys
  and no `SCRATCH`, which only HRC writes at birth (946d366c) (2026-11-16).
- Set `ASP_HOME` to a writable scratch, or temp-dir creation fails with EPERM (`docs/closeout-evidence.md#cli-dry-run-smoke`).

## Proven when

Each harness's dry-run prints `── command ──` with the bundle path under the scratch ASP_HOME and exit 0; the claude
`--settings` file has `idleCompaction: false`; `--model-reasoning-effort high` puts `--effort high` in the claude
argv; the agent-harness refusal and the model refusal print their reasons with exit 1; `asp agent … --print-command`
puts the prompt after the profile priming; `asp gui --print-command` names the scratch `CODEX_HOME`.

Driven 2026-12-28 on scratch `t-17844` against checkout 25aebfe8 (T-17844; the T-17076 commands gave the same results):
`var/wrkq-artifacts/T-17844/03-run-launch/drive.txt` (every T-17076 leg rerun; T-11379, T-12329 and T-14446 reproduce; new:
the Muse legs above). Not driven: a real (non-dry-run) launch, which needs a model login and belongs to HRC's own verification.
