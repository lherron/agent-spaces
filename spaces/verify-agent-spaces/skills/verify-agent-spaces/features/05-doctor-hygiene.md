# 5. Doctor and hygiene

The product's own health and quality checks: environment (`asp doctor`), harness detection (`asp harnesses`),
the agent-hygiene lint over skills and agent roots (`asp lint --hygiene`), and the resident-prompt cost report
(`asp token-rent`). Code: `apps/cli/src/commands/{doctor,harnesses,lint-hygiene,token-rent}.ts`. Docs:
`docs/agent-hygiene/README.md`, `docs/agent-hygiene/lint-rules.md`.

## Sub-features

- `asp doctor [--json]`: claude binary and version, ASP_HOME, cache and snapshot writability, the shared spaces
  root (a plain directory; no git-remote probe since T-10370), the project, agent roots, the profile-model audit.
- `asp harnesses [--json]`: each harness (`agent-harness` default, `claude`, `claude-hrcpty`, `codex` experimental,
  `codex-hrcpty`, `antigravity-hrcpty`, `muse`; `claude-hrcpty` and `codex-hrcpty` reuse the base detection;
  `antigravity-hrcpty` (e5b290be) has no base: it finds `agy` on PATH (`/opt/homebrew/bin/agy`) and reports no version,
  no capabilities and google models, and with `agy` off PATH it reads `available: false`, `agy was not found on PATH`) with path, version, capabilities and models per
  provider. JSON shape `{defaultHarness, harnesses: [{id, name,
  detection: {available, version, path, capabilities}, modelProviders[], experimental}]}` (`codex` alone is
  `experimental: true`; `codex-hrcpty` is not).
- `asp lint --hygiene [path] [--strict] [--baseline f] [--update-baseline]`: advisory `W4xx` findings with file:line;
  `--strict` exits nonzero on error severity. `--update-baseline` writes `<path>/.hygiene-baseline.json` and a rerun with
  `--baseline` suppresses those findings.
- `asp lint --judge <unit path>` (its own flag, not a hygiene option): runs the tier-2 rubric judge over exactly one
  unit through the agent-loop SDK (scope `clod@agent-loop:hygiene-judge/worker`). Zero units refuses `No hygiene unit
  found at <path>` and more than one `--judge assesses ONE unit; <path> resolves to N units`, both exit 1 before any
  model run (`apps/cli/src/commands/lint-hygiene.ts#runJudgeCommand`).
- `asp token-rent [--agent a] [--json] [--now iso] [--usage-since iso] [--since ref]`: resident system-prompt tokens
  per agent priced against HRC run frequency from `var/state/hrc/state.sqlite`. The prompt comes from the agent's
  newest usable `broker_invocations` spec (the newest per scope, then the first, newest-first, whose prompt is still
  on disk): `launch.systemPromptFile` when the spec has one (claude, muse), else for codex
  only the praesidium-context block of `$CODEX_HOME/AGENTS.md` (between the `BEGIN`/`END praesidium-context`
  markers, trimmed), never the whole file. Sections split on `\n\n---\n\n`. Agents with no usable invocation report 0
  with `missingPromptArtifact: no broker invocation whose resident prompt is still on disk`. `--json` rows carry
  `invocationId`, `harness` and `systemPromptFile`; `harness` is the spec's frontend (`claude-code`, `codex`,
  `muse-cli`, `antigravity-cli`, or null when unpriced), not the `broker_driver` the HRC DB groups by.
  **Broken on the live HRC DB since 2026-11-30 (product gap T-14891):** its newest-per-scope window carries every
  `spec_projection_json` through the sort (`apps/cli/src/commands/token-rent.ts#loadLatestInvocationPrompts`).
  With 7,526 rows /
  1,093 MB of specs (5,781 `codex-app-server` rows, 1,204 on 2026-11-23) both drive calls ran about 12 min and failed
  `asp: stdout maxBuffer length exceeded` (`--json`: `{"error":{"message":"stdout maxBuffer length exceeded"}}`), no
  report. The same window over ids alone answers in 0.8 s (`T-14890/05-doctor-hygiene/{drive,query-timing}.txt`).

## How to get to it

`asp doctor` from the scratch project with its `ASP_HOME`. `harnesses`, `token-rent` and hygiene need no scratch;
token-rent reads the HRC DB read-only. Pass `--now` to token-rent so two runs compare.

## Driving it

```bash
cd $AVS_PROJECT && asp doctor                                   # All checks passed!
asp harnesses                                                    # 7/7 available
asp lint --hygiene ~/praesidium/var/agents/clod | tail           # W410/W412/W413 info findings on 2026-11-23
asp lint --hygiene $AVS_PROJECT/spaces/avs-demo/skills/avs-probe # Scanned 1 unit, no findings
asp lint --hygiene $AVS_PROJECT/spaces/avs-demo --strict; echo $? # Scanned 0 units, exit 0
asp lint --judge ~/praesidium/var/agents/clod                     # resolves to 4 units, exit 1 (no model run)
asp token-rent --agent clod --now 2026-11-02T09:30:00Z
asp token-rent --json --now 2026-11-02T09:30:00Z > $OUT          # 31 agents, 27 priced on 2026-11-23 (arris, blaze, foundry, stella unpriced); maxBuffer failure after ~12 min on 2026-11-30 (T-14891)
python3 ~/praesidium/var/wrkq-artifacts/T-12323/05-doctor-hygiene/rent-check.py $OUT <agent>   # reported == computed
sqlite3 -readonly ~/praesidium/var/state/hrc/state.sqlite \
  "select broker_driver, count(*), sum(json_extract(spec_projection_json, '$.launch.systemPromptFile') is not null)
     from broker_invocations group by 1;"
```

## Gotchas

- `asp lint --hygiene <space dir>` scans 0 units and passes, even with `--strict`. Point it at a skill directory,
  an agent root or `var/agents`, never at a space root.
- The `claude-code-hrcpty` broker driver's invocations carry `launch.systemPromptFile` (1193/1193 on 2026-11-30) and
  report harness `claude-code`, so hrcpty Claude seats price like tmux ones. `antigravity-cli-hrcpty` (24/24, live
  since 2026-11-19) prices the same way with harness `antigravity-cli`: neon matched `rent-check.py` exactly
  (2026-11-23, `T-14445/05-doctor-hygiene/drive.txt`). token-rent prices any agent HRC still has invocation rows
  for; HRC's own retention, not `var/agents`, decides which archived agents appear (larry and slugger had none on
  2026-11-30; smokey and curly still did). The HRC driver mix on 2026-11-30 (rows, first, last):
  `claude-code-hrcpty` 1193 (10-29..11-30) and `codex-app-server` 5781 (09-16..11-30) are live (codex prices through
  its AGENTS.md); `codex-desktop` 66, `foundry-resident` 420 and the new `claude-desktop` 26 (11-23..11-24, frontends
  `claude-desktop`/`claude-code-cli`, vega's Desktop joins) carry no prompt file, so their agents are unpriced;
  `antigravity-cli-hrcpty` 31 prices; `claude-code-tmux` 8 and `codex-cli-tmux` 1 are retired, and `arris-resident`
  and `muse-serve` rows are gone (they were 11 and 1 on 2026-11-23).
- A seat's own newest invocation is the one priced while its prompt file exists, so `token-rent --agent <you>`
  shows this seat's task context (`Task ID: T-…`) as a layer.
- `asp doctor`'s `Shared spaces root found` row is the agents root (`~/praesidium/var/agents`); its `--json` check
  name stays `registry` for compatibility. It is not the retired spaces registry.
- `asp doctor` checks the claude binary only; codex, muse and pi detection is `asp harnesses`.
- `asp doctor` writes: its asp_home row creates `cache/ projects/ repo/ snapshots/ sources/ tmp/` under env
  `ASP_HOME` (or `~/.asp`), ignoring `--asp-home`, while the row prints the `--asp-home` path (product gap T-11378; again 2026-11-02). An exported but empty `ASP_HOME=` resolves to the cwd: `asp doctor` then
  creates `cache/ projects/ repo/ snapshots/ sources/ tmp/` and `.asp.lock` in the current directory
  (`T-12323/05-doctor-hygiene/drive.txt`).
  Export `ASP_HOME=<scratch asp-home>`; never rely on the flag alone (2026-10-19, throwaway-HOME probe in
  `T-11375/05-doctor-hygiene/drive.txt`).
- `asp lint --hygiene --update-baseline` writes `.hygiene-baseline.json` into the target: drive it on a scratch copy
  (`cp -R ~/praesidium/var/agents/clod <root>/hyg`; 6 entries, then `--baseline` leaves none, 2026-11-09,
  `T-12763/05-doctor-hygiene/drive.txt`). `--judge` on a single unit launches a model run
  (`apps/cli/src/commands/lint-hygiene.ts#runJudgeViaSdk`); drive only its refusals.

## Proven when

`asp doctor` passes on the scratch; `asp harnesses` shows 7/7 with a default per provider; hygiene on a real agent
root returns findings with file:line and on the probe skill scans 1 unit; token-rent prices every agent whose
newest invocation carries a prompt (claude and codex drivers in the count above), and `residentTokens` equals the
sum of `ceil(section chars / 4)` over the priced text for claude agents and codex agents (the codex ones over their
context block only). `asp harnesses --json` lists `gpt-6.1-terra` for agent-harness, codex and codex-hrcpty
(e3bb1213).

Driven 2026-11-30 on scratch `t-14890` against checkout ed9ff9fe (T-14890):
`var/wrkq-artifacts/T-14890/05-doctor-hygiene/drive.txt` (doctor, harnesses 7/7 with claude 2.1.332 and codex 0.172.0,
hygiene, baseline and judge refusals as on 2026-11-23; T-11378 reproduces; **the token-rent clause is red**: both
calls failed on stdout maxBuffer after ~12 min, product gap T-14891, so `rent-check.py` had no report to check). Last
green token-rent: 2026-11-23, `T-14445/05-doctor-hygiene/drive.txt` (clod, mable, cody, larry and neon matched exactly).
