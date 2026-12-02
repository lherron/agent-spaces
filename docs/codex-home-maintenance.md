# Maintaining Codex homes

`asp gc --scope-roots` maintains the local Codex homes under the selected ASP
home. It has its own dry run and can apply a reviewed plan. On max3, the ASP
home is `~/praesidium/var/spaces-repo`.

```sh
~/.bun/bin/asp gc --scope-roots --asp-home ~/praesidium/var/spaces-repo \
  --dry-run --json > codex-home-plan.json
~/.bun/bin/asp gc --scope-roots --asp-home ~/praesidium/var/spaces-repo \
  --approved-plan codex-home-plan.json --json
```

The report gives allocated bytes per home and separate counts and logical bytes
for session JSONL. Whole-home retirement requires an unreachable project or
agent, 30 days since the newest write, an inspectable transcript tree, and no
open-file or process path reference. The project inventory covers the first two
levels of `~/praesidium`, current checkouts in `under-construction`, and each
home's recorded project path. It uses the compiler's canonical and project-local
agents roots and protects project-defined targets. A moved project with a
matching basename, ambiguous layout, or current ad-hoc hash home is retained.

Each retired home gets a private archive under `<ASP_HOME>/codex-home-archive`.
Its manifest records the original path, the preserved relative file paths and
their byte sizes and SHA-256 hashes. The collector verifies and flushes the
archive, then rechecks the source inventory and open files before retirement.
The archive covers `sessions`, `archived_sessions`, `history.jsonl`, and
`session_index.jsonl` in each supported home layout.

The collector can reclaim storage in a retained home by rotating a closed
`logs_N.sqlite` family over 64 MiB, or replacing matching closed plugin and cache
files with private APFS clones. APFS clones share disk blocks until written and
keep separate files. The report lists files reopened during maintenance and cache
files whose identity changed after planning. Those files stay in place. Other
filesystems keep their existing cache copies. The
volume readings before and after each phase measure available capacity.
Per-file allocation, including the output of ordinary `du`, counts shared
blocks for each file. Other activity on the same volume can move capacity
during a run.

## Daily run on max3

After the reviewed first run, the primary operator can install the 04:20
local-time LaunchAgent. It runs the same installed CLI and logs volume capacity
and per-home results in
`~/praesidium/var/logs/agent-spaces/codex-home-gc.log`.

The runner appends JSON lines. Each run records `gc.started`, before and after
`capacity.measured` readings, one `home.decided` record per home, a
`gc.reported` summary with any phase-by-phase capacity data, and `gc.exited`
with the exit code. Failed runs also record available diagnostics. Per-home
records include allocation, transcript counts and bytes, rotation and cloning
bytes, and skipped files.

The loaded job reads the runner from the checkout at each scheduled firing.
The next calendar run after the checkout update appends the new format to the
same log. Earlier text records remain available for the footprint review.
Foundry's `log-format` probe reads the newest line, so the format change needs
no rewrite of the historical records or reload of the job.

```sh
cd ~/praesidium/agent-spaces
job="$HOME/Library/LaunchAgents/com.praesidium.codex-home-gc.plist"
bun scripts/codex-home-gc-plist.ts > "$job"
plutil -lint "$job"
if command -v praesidium-adopt >/dev/null; then praesidium-adopt "$job"; fi
launchctl bootstrap "gui/$(id -u)" "$job"
launchctl print "gui/$(id -u)/com.praesidium.codex-home-gc"
```
