# 6. The aspd compile service

`aspd` serves the ASPC compile and inspection plane (`aspc/0.1`, NDJSON JSON-RPC over a Unix socket) from one
immutable release in an explicit namespace. HRC compiles every launch through it. Code: `scripts/aspd-service.ts`
(the verbs: init, start, stop, restart, supervise, activate, log-dir, status, front-door-*, sole-enable, worker-policy; Bun aspd, raspd, the
supervisor layer (`supervisor.ts`: launchd on darwin, systemd on linux, `daemon-launch.ts`) and namespace records under
`scripts/aspd-service/`), `harness/aspc-facade/src/aspd/`, methods and
validators in `contracts/aspc-protocol/src/{types,schemas,inspection-params}.ts`, the client
`spaces-aspc-protocol/unix-client`. Doc: `docs/aspd.md`.

## Sub-features

- Namespace layout: `releases/<releaseId>`, `bin/{aspd,raspd}` (the stable executables, below), `service/config.json`
  (plus `active.json`, `activations.ndjson`, and `launchd-run.sh`/`raspd-launchd-run.sh` once supervised),
  `run/aspd.sock`, `run/aspd.json` (the running record), `state/asp-home`, `logs/`. `aspd-init` writes the config (socket path, `ASP_HOME=<ns>/state/asp-home`, `inheritEnv` HOME PATH USER
  LOGNAME SHELL TMPDIR LANG) and no `supervisor`. The system namespace's config sets `ASP_HOME` to
  `var/spaces-repo` by hand, not the init default.
- `aspd-activate <ns> <releaseId>`: retire the running daemon, record the selection, start the release, and finish
  only when `aspc.hello` answers with that release's identity; it returns `{activation, beganAt, retired, started,
  completedAt, executableMode}` plus `stableExecutables` in fixed mode and `raspdRetired`/`raspdStarted` when fronted. `aspd-start` (a second start returns `alreadyRunning`; a running release other than the selection
  refuses `activate instead`), `aspd-stop` (`{stopped: false, reason: "not running"}` when stopped), `aspd-restart`.
- `supervise <ns> <label>` (script only, no recipe) hands the namespace to launchd (the system namespace is
  `com.praesidium.aspd`): it writes `~/Library/LaunchAgents/<label>.plist` and `service/launchd-run.sh`, adopts the
  plist with `praesidium-adopt` (ProgramArguments start with `~/.local/bin/praesidium-launch`;
  `AssociatedBundleIdentifiers` `com.praesidium.AgentHost`), re-adopts before every bootstrap, and retries a
  bootstrap error 5 for up to 4 attempts in all, 2 s apart (`scripts/aspd-service/launchd.ts#BOOTSTRAP_ATTEMPTS` and `scripts/aspd-service/launchd.ts#BOOTSTRAP_RETRY_MS`;
  T-10818). The plists set `ProcessType` `Interactive` (9f963a91, T-12535; without it launchd ran the daemons at
  PRI 20); on the sole system namespace only `com.praesidium.raspd.plist` is left (2026-12-21). Then stop is `bootout`, restart `kickstart -k`.
- **systemd on Linux (dfa8e838, 74cbcbe2).** `scripts/aspd-service/supervisor.ts` picks the supervisor by platform
  (`no user supervisor on <platform>` elsewhere); a recorded `config.supervisor.kind` wins. On systemd, `supervise
  <ns> <name>` writes `~/.config/systemd/user/<name>.service` (`.service` appended to a bare name; `Type=exec`,
  `ExecCondition=:/usr/bin/test -x <script>`, `ExecStart=:/bin/sh <ns>/service/systemd-run.sh`, `Restart=always`,
  `RestartSec=1s`, `TimeoutStopSec=180s`, `WantedBy=default.target`), then `systemctl --user enable --no-reload` and
  `daemon-reload`; with no selection it only registers the inactive unit and returns `{supervised}`. The raspd unit
  defaults to `praesidium-raspd.service` (`raspd-systemd-run.sh`) and must differ from Bun's. Start/stop/restart are
  `systemctl --user`; Linux activation skips codesign (`signingIdentity: null`). On max3 the branch is reachable only
  with a pre-seeded systemd `config.supervisor` and a stub `systemctl` (2026-11-30, `T-14890/06-aspd/svc-systemd.sh`,
  `drive.txt`); real unit behavior, boot enablement and raspd's Linux paths (getrandom, `/proc/self/environ`, ICU4X
  catalog collation and its `catalog_collation_init` refusal) are Linux-node facts.
- **Stable executables (T-12225, d6e8c923/c9f35e8f).** Activating a release whose `release.json` `capabilities` lists
  `aspd.fixed-executable-release-root/v1` (built at or after c9f35e8f) stops the daemons, copies
  `<release>/libexec/{aspd,raspd}` to `<ns>/bin/`, re-signs them `codesign -i com.praesidium.{aspd,raspd}`, and runs them as `serve --socket …
  --release-root <releasePath>`: `executableMode: "fixed"`. Any older release runs in place from its own launcher
  (`<release>/libexec/aspd serve --socket …`, no `--release-root`, no `executablePath`): `executableMode:
  "legacy-release"` and one `{"event":"stable-exec.legacy-fallback",…}` line in `activations.ndjson`. Rolling back to
  a pre-c9f35e8f release takes that path. The release top-level `aspd`/`raspd` are now small launcher scripts
  (`--release-info`, then `exec libexec/<name>`), so `cmp <release>/aspd <ns>/bin/aspd` always differs.
- **Signing identity (f0b6e255).** `config.codeSigningIdentity`, then `PRAESIDIUM_CODE_SIGNING_IDENTITY`, wins, and
  `-` forces ad hoc. Otherwise a node whose signing keychain exists
  (`~/Library/Keychains/praesidium-codesign.keychain-db`, or `PRAESIDIUM_CODESIGN_KEYCHAIN`) signs as
  "Praesidium Local Code Signing": activation unlocks it from the password file under `var/codesign/` and signs by
  certificate SHA-1 restricted to that keychain. A node without the keychain signs ad hoc, and Linux does not sign
  (`resolveSigningIdentity` in `scripts/aspd-service/daemon-launch.ts`). A stable identity keeps macOS TCC grants
  across releases; an ad hoc cdhash changes every build and re-prompts. max3, hrcdev and mini were re-signed this way
  on 2026-12-01.
- **Release reclamation after activation.** Once `activate` has printed its result, it asks the HRC beside the
  namespace (`<root>/run/hrc/hrc.sock` for `<root>/aspd`) which releases HRC still needs, then removes the rest.
  Kept: active, rollback, newest three, any a process names or holds open, any HRC lists. `activations.ndjson` gets a
  `releases.reclaimed` line with `kept`, `removed`, `inUse` and `failed`, or `releases.reclaim-skipped` with the
  reason, and stderr warns. The activation succeeds either way. A scratch namespace has no HRC beside it, so it keeps
  everything and logs the skip. Release builds still prune their separate output root. Driven on a scratch namespace with a
  stub HRC at `<scratch>/run/hrc/hrc.sock` that listed one of five planted old releases: that one and the newest three stayed
  and the other two went (2026-12-28, `T-17844/06-aspd/drive.txt`, `reclaim-stub.ts`). On max3 it took the system namespace
  from 58 releases to 16.
- `aspd-status <ns>`: `namespace`, `socketPath`, `supervisor` (with `enabled`: null on launchd, the unit's
  `is-enabled` on systemd), `supervisorPid` (dfa8e838) and `launchdPid` (launchd or unsupervised only; omitted on
  systemd, where `frontDoor` reports `raspdSupervisor`/`raspdSupervisorPid`) (all null when unsupervised),
  installed releases, `selectedRelease`, `runningProcess` (with `executablePath` in fixed mode), `serving` (the live
  `aspc.hello` reply, or `{unavailable}`), `runningEqualsSelected`, `frontDoor` (`{mode: "direct", bunSocket,
  publicFrontDoor: null}` unfronted). It sends `aspc.hello` and `version`, so it adds `rpc.request` lines and usage
  rows on that daemon (on raspd's `raspd.log` when fronted). A relative namespace refuses `namespace must be absolute`; an
  uninitialized one `namespace not initialized: <ns>/service/config.json`, exit 1.
- Front door (raspd, P-00890): `just aspd-front-door-enable <ns> [label]` / `aspd-front-door-disable <ns>` /
  `aspd-front-door-status <ns>` (`aspd-service.ts front-door-*`). Enable needs a selected release containing `raspd`,
  moves Bun to `run/aspd-bun.sock`, starts raspd on `run/aspd.sock` (plus `run/raspd.json`, `run/raspd-kernel.sock`,
  `<logDir>/raspd{,.err}.log`) and records `frontDoor {bunSocketPath, label}` in the config; the label is used only
  when supervised. Status then reads `mode: "fronted"`, `bunAnswering`, `raspd.executablePath`, `raspdLaunchdPid`,
  `publicFrontDoor.native` (the 13 ops raspd answers itself: `aspc.hello`, `health`, `version`, `surface`,
  `catalogAgents`, `inspectAgent` (333d21e7, T-13054: never relayed), `resolveRuntimeDeclaration`,
  `observeRuntimeCapability`, `observeContinuationArtifact`, `compileHarnessInvocation`, `inspectRuntimePlacement`,
  `catalogAgentInspection`, `inspectAgentSelection`) and both releases. `raspd.log` lines carry `servedBy: native|bun`
  and `relay`. The two identifier-only inspection operations also appear as unfenced 60-second Long reads on
  `cardo aspd`. raspd refuses `prepareProcessInvocation` (-32601 `op_unsupported`) in fronted and sole mode.
  Only unknown
  methods and compile fallbacks still reach Bun when fronted (`servedBy: bun`, `relay: relayed`). Disable stops raspd
  and puts Bun back on the public socket (`mode: "direct"`); it refuses while sole.
- **Roles: direct, fronted, sole (a7bc2bf7/a17fa694, T-13055/T-13039).** `status.role` and the activate result's
  `role` name it. `just aspd-sole-enable <ns>` (`aspd-service.ts sole-enable`) works only from fronted (from direct:
  `namespace is direct; run front-door-enable first, sole is entered from fronted`) and only on a release whose
  `capabilities` list `raspd.sole/v1` (every build since a7bc2bf7; older: `predates raspd sole mode (no raspd.sole/v1
  capability)`). It stops Bun and raspd and restarts raspd alone on `run/aspd.sock` with no upstream: `aspd-bun.sock`
  gone, `status.runningProcess` and `launchdPid` null, `frontDoor {mode: sole, bunSocketExists: false, bunJobLoaded:
  null}`, `version.frontDoor.role: sole`; an unknown method is refused natively (`op_unknown`, `relay: refused`). In
  sole, `start` reports `raspd.alreadyRunning`, `activate` of a pre-sole release refuses before anything stops, and
  `activate` of a sole release returns `raspdRetired`/`raspdStarted` with no `retired`/`started`.
  `front-door-enable` is the way back (`from: sole`); with a label other than the recorded one it refuses `… front-door-enable
  keeps it`.
- **Worker policy (135c5d1e..4268d112).** `<ns>/worker-policy.json` sends named agents to the release's Rust broker
  (`harness-broker-experimental`, features 7 and 8). `aspd-service.ts worker-policy <ns>` prints it (no file: v1, no
  overrides); `worker-policy <ns> <file>` validates and replaces it (mode 600); no recipe. Never pass a file with the
  system namespace. Compiles read it each time, so no restart is needed. v2 overrides are `{agent, scope:
  "all-projects", driver}`; Claude drivers are accepted only for `rector` (`invalid ASP worker policy override`
  otherwise). An invalid file refuses (`invalid ASP worker policy`, exit 1) at the verb and at `activate`, before
  anything stops. The system file on 2026-12-07: faber on `codex-app-server`, rector on `claude-code-hrcpty` and
  `claude-code-tmux` (unchanged on 2026-12-28, `T-17844/06-aspd/drive.txt`).
- Methods: `aspc.hello`, `catalogAgents`, `inspectAgent`, `catalogAgentInspection`, `inspectAgentSelection`,
  `compileHarnessInvocation` (v2 requests only), `resolveRuntimeDeclaration`, `inspectRuntimePlacement`,
  `observeRuntimeCapability`, `observeContinuationArtifact`, `prepareProcessInvocation`. Refusals: `-32601 Method
  not found`, `-32602 Invalid params` with `data.issues[]`, each `{path, code, message}` rooted at `params.` with the
  message leading with that path (`params.evaluationContext must be an object`). Every refusal also carries
  `data.reason` and `data.advice` (`op_unknown`, `invalid_params`); a bad frame is `-32700` with `empty_frame` or
  `frame_too_large` (over 16777216 bytes) (f6acf0ee). Through raspd (fronted or sole), a params refusal on a native
  op comes from raspd's disposition table instead: `-32602 Invalid params: raspd refused: Params fail Bun's aspc params
  validator … [invalid_params]` with `data {reason, advice}` and no `issues[]`, except the two identifier-only inspection ops, whose refusals carry
  `issues[]` (2026-12-07). `catalogAgentInspection` takes `projectId` and `includeThreadCapability` (adds `threadCapable`
  per agent, 98cab080). Under a khome `HOME` it answers `AGENT_INSPECTION_PRODUCER_UNAVAILABLE` (503).
- Discovery: `health`, `version`, `surface` accept absent or empty params. Health is process-only; version reports
  the serving build/interface/capabilities; surface projects registered ops with summaries and stream declarations.
- Request log: one canonical JSON `rpc.request` per complete request (listener, op, client, caller, outcome, durationMs;
  `caller` is `unknown` when the request names none, as with `avs aspc`),
  including malformed frames and unknown ops. Registered compile calls additionally retain operational
  `request.answered` (method, startedAt, durationMs, outcome, replyBytes; error on refusal, phases on compilation), and each successful compile adds a `compile.prompt_size` line (d297c9d2).
  New lines in `aspd.log` and `aspd.err.log` are L2 JSON (`{ts, level, component, event, data}`); read `data.*`. The
  system `aspd.err.log` still holds 1731 plain pre-L2 lines from before 2026-10-26 (and `raspd.err.log` 33), so filter
  `^{` before parsing (2026-11-16).
- **Observation kernel (d6417322, cardo protocol 3).** raspd also serves a cardo kernel on `run/raspd-kernel.sock`
  and writes a registry record for mount `aspd` (pid, socket, `protocol {major: 3}`, cardo rev, graphs) at
  `<kernel root>/run/cardo/kernels/aspd.json`, removed when raspd stops. The system namespace passes no root, so raspd
  uses `CARDO_ROOT`, then `~/praesidium/var` (`crates/raspd/src/kernel.rs#default_root`; cardo's own default moved in lattice-v1.41): record `~/praesidium/var/run/cardo/kernels/aspd.json` (pid = `raspdLaunchdPid`), log
  `~/praesidium/var/logs/aspd/kernel.log`. Since 6012bc3a aspd-service starts every other namespace's raspd with
  `--kernel-root <ns>/kernel`, whatever `HOME` is (`scripts/aspd-service/raspd.ts#startRaspd`), so its record, log and
  graphs stay under `<ns>/kernel/{run,logs,state}` (2026-12-21, `T-17076/06-aspd/drive.txt`). The aspc listener serves
  independently of mount startup. On 2026-12-28 the system record named pid 53502 = `raspdLaunchdPid`, protocol 3.12, cardo
  lattice-v1.41 (b167a18). raspd holds `aspd.json.lock` beside the record while it serves
  (6c4c2ef9); the lock file stays after a stop. `just conform-aspd` grades the kernel on a built release (feature 7).
- **Windows worker (51ef5e23..6012bc3a).** `just aspd-deploy-windows alphawin <sha>` (Mable primary) and `just
  aspd-status-windows alphawin` run `scripts/aspd-service/windows.sh` over ssh; any other host refuses `Expected alphawin`,
  a short sha `Expected full source SHA`, exit 1. The HRC keeper's per-user `aspd` task supervises it, not
  `config.supervisor`. Status is a read: one JSON line `{ok, role, sourceCommit, releaseId, runningEqualsSelected,
  keeperOwned, stopped, …}`, `sole` on `asp-8abddc329d71-20261227T162625Z-0ab4ed` on 2026-12-28. Deploy and everything Windows-side is source only
  (`docs/aspd.md` "Windows worker").
- **raspd compile changes in the 335d8f60 release (source only, `T-17076/sources/06.md`).** Placement inspection runs
  each prompt exec section once, not three times (780fd98a); a timed-out exec section has its whole process tree killed
  (process group on Unix, job object on Windows; 7d492edd); the Claude system prompt goes by
  `--system-prompt-file`/`--append-system-prompt-file` on every platform (155a4ad6, the file feature 5's token-rent reads);
  macOS Claude and Codex compiles get the `zdotdir/bin/git` guard (9de511c9); Windows seats pass more system variables
  (c4fda0e8). Driven: `catalogAgentInspection` with `agentsRoot` refuses `-32602` `params.agentsRoot is not accepted`
  (`forbidden_input`, f1bf8a35; 2026-12-21).
- **raspd compile changes through d4ee2111 (source only, `T-17844/sources/06.md`).** raspd compiles Muse seats (`muse-hrcpty` to the
  `muse-cli-hrcpty` driver, contributor mode on; 6f21b91b, d4ee2111; their homes are in feature 2). Codex home directories are
  updated in place (2f89f787). A failed OS random read is a compile diagnostic, not a panic (b18a0103).
- `aspc manifest|verify-release` (the compiler CLI) produces and checks the frozen release manifest.
- `just build-aspd-pilot-client <abs root>` builds the T-08539 aspd pilot client (the historical HRC stand-in for
  `scripts/aspd-pilot/scenario.ts --client`) after a source-closure gate; it refuses a dirty checkout (source,
  `scripts/aspd-pilot/build-client.ts`; not driven).

## How to get to it

System namespace, read-only: `just aspd-status ~/praesidium/var/aspd` (or `bun scripts/aspd-service.ts status …`,
which posts no wrkp fact) and `avs aspc ~/praesidium/var/aspd/run/aspd.sock <method>`. Isolated namespace:
`<scratch>/aspd-ns`, filled with `just install-asp-release <release dir> <ns>/releases` (feature 7).

## Driving it

```bash
just aspd-status ~/praesidium/var/aspd                     # role sole; runningEqualsSelected; runningProcess null; raspdLaunchdPid
avs aspc ~/praesidium/var/aspd/run/aspd.sock version       # frontDoor.sourceCommit == release.sourceCommit, role sole, 13 native ops
codesign -dvv ~/praesidium/var/aspd/bin/aspd               # Identifier=com.praesidium.aspd, Authority=Praesidium Local Code Signing
avs aspc ~/praesidium/var/aspd/run/aspd.sock aspc.hello    # catalogAgentInspection and inspectAgentSelection true
avs aspc ~/praesidium/var/aspd/run/aspd.sock aspc.catalogAgents "{\"evaluationContext\": $(cat $CTX)}"
grep '"aspc.catalogAgents"' ~/praesidium/var/logs/agent-spaces/raspd.log | tail -1   # listener raspd, servedBy native
avs aspc ~/praesidium/var/aspd/run/aspd.sock aspc.noSuchMethod          # -32601 op_unknown; raspd.log servedBy native, relay refused
avs aspc ~/praesidium/var/aspd/run/aspd.sock aspc.catalogAgents '{}'    # -32602 "Invalid params: raspd refused: …", no issues[]
jq '{pid,socket,state}' ~/praesidium/var/run/cardo/kernels/aspd.json    # pid == raspdLaunchdPid; note it and the mtime
NS=<scratch>/aspd-ns   # run every scratch verb through a wrapper that sets HOME=<scratch>/khome (Gotchas)
just install-asp-release ~/praesidium/var/aspd/releases/<sole-capable id> $NS/releases   # and a pre-sole one (no raspd.sole/v1)
just aspd-init $NS; just aspd-status $NS                  # serving unavailable, selectedRelease null
just aspd-activate $NS <sole-capable id>                   # role direct, executableMode fixed
just aspd-sole-enable $NS                                  # refuses: namespace is direct
just aspd-front-door-enable $NS; just aspd-front-door-status $NS   # fronted, 13 native
jq '{pid,socket}' $NS/kernel/run/cardo/kernels/aspd.json    # the scratch raspd's own record; none under khome
avs aspc $NS/run/aspd.sock aspc.catalogAgents "{\"evaluationContext\": $(cat $CTX)}"   # $NS/logs/raspd.log servedBy native
just aspd-activate $NS <pre-sole id>; just aspd-sole-enable $NS    # activates while fronted; sole-enable refuses (no raspd.sole/v1)
just aspd-activate $NS <sole-capable id>; just aspd-sole-enable $NS   # mode sole; status role sole, runningProcess null
just aspd-start $NS; just aspd-stop $NS; just aspd-start $NS       # raspd.alreadyRunning / raspd stopped / raspd started
just aspd-activate $NS <pre-sole id>                       # refuses; still serving sole
just aspd-front-door-disable $NS                           # refuses while sole
just aspd-front-door-enable $NS; just aspd-front-door-disable $NS  # from sole -> fronted -> direct
just install-asp-release $LEGACY $NS/releases                # a pre-c9f35e8f release; see Gotchas for where one survives
just aspd-activate $NS <legacy id>                         # executableMode legacy-release; one legacy-fallback line
just aspd-activate $NS <fixed id>                          # a releases.reclaim-skipped line: no HRC beside a scratch ns
just aspd-stop $NS; just aspd-status $NS                   # runningProcess null, unavailable
aspd-service worker-policy $NS                             # v1, overrides []; a bad file refuses, exit 1, nothing written
# mount lock: while $NS is fronted, start a second raspd by hand on its kernel root
$NS/bin/raspd serve --socket <scratch>/lk/a.sock --release-root <release> --log <scratch>/lk/r.log --kernel-root $NS/kernel &
grep raspd.kernel_failed <scratch>/lk/r.log                # … aspd.json.lock is held by another instance; aspc health still ok
bash scripts/aspd-service/windows.sh status alphawin       # ok, keeperOwned, runningEqualsSelected true, stopped false
just aspd-status ~/praesidium/var/aspd                     # same raspdLaunchdPid (launchdPid null in sole): untouched
jq .pid ~/praesidium/var/run/cardo/kernels/aspd.json; stat -f %m ~/praesidium/var/run/cardo/kernels/aspd.json   # unchanged
bun test scripts/aspd-service.test.ts scripts/aspd-service-retention.test.ts   # 24 across both: launch script, stable exec, adoption, error-5 retry, retention
plutil -extract ProcessType raw ~/Library/LaunchAgents/com.praesidium.raspd.plist  # Interactive; the aspd plist is gone in sole
# systemd branch on macOS: stub systemctl (logs argv; LoadState loaded, MainPID 0, is-enabled enabled) first on PATH
NS2=<scratch>/ans2; aspd-service init $NS2; jq '.supervisor={kind:"systemd",unit:"t-aspd.service",unitPath:"<khome>/.config/systemd/user/t-aspd.service",launchScript:"'$NS2'/service/systemd-run.sh"}' …
aspd-service supervise $NS2 t-aspd                         # {supervised}; unit file under khome; stub: enable --no-reload, daemon-reload
aspd-service status $NS2                                   # supervisor.enabled true, supervisorPid null, no launchdPid
aspd-service supervise $NS2 other-unit                     # refuses: already supervised by t-aspd.service
```

Run the scratch verbs as `bun scripts/aspd-service.ts <verb> $NS` (the `just` recipes post a `run.settled` fact) with
a stripped environment (`env -i HOME=<scratch>/khome PATH=… USER=… LOGNAME=… SHELL=… TMPDIR=… LANG=…`) so the daemon
inherits no seat variables and signs ad hoc; `T-17076/06-aspd/svc.sh` is that wrapper and
`svc-systemd.sh` the same with the stub `systemctl` directory first on PATH.

## Gotchas

- **Keep the khome wrapper, though no longer for the kernel record (6012bc3a ended T-13646).** aspd-service isolates each
  scratch raspd's record by itself; two fronted namespaces under one khome each had their own (2026-12-14). The wrapper
  still keeps activation off the node's signing keychain and Claude compiles off the real `~/.claude.json` (source,
  `crates/raspd/src/compile/workspace_trust.rs`). Its cost is the 503 from `catalogAgentInspection` above.
  - A raspd started by hand without `--kernel-root` still targets the system record. At or after 6c4c2ef9 it needs the
    mount lock: while another raspd holds it, the newcomer logs `raspd.kernel_failed` (`lock Cardo mount aspd: … is held
    by another instance`), serves aspc without a kernel and leaves the record alone. An older binary takes no lock,
    overwrites the record and deletes it on stop, as on 2026-11-23.
  - Record the system pid and mtime, or "absent", before and after a drive; unchanged is the pass condition. Don't run
    `scripts/raspd-front-door-e2e.ts` on a shared host: it spawns one raspd directly with the real `HOME`.
    `raspd-sole-supervised-e2e.ts` registers real launchd jobs (source).
- **A rollback can reject today's worker policy (source, not driven).** `activate` checks `worker-policy.json` with the
  checkout's parser, not the target release's. Installed releases 135c5d1e, 15d9db68, 749b3a26, 2d54e512, dfbd42b4 and
  b01e4a8b can't parse the current system file (only 135c5d1e is still installed, 2026-12-28), so one of them would activate and then refuse qualifying Codex
  compiles with -32603. Publish a compatible policy first (`docs/standalone-asp-releases.md`).
- **Activating the already selected release loses the rollback** (product gap T-17849): `previousReleaseId` becomes that same
  id, and the next reclamation may delete the real rollback. Driven on a scratch namespace: A, C, C left `previousReleaseId`
  C, and with a stub HRC and three newer releases beside it A was removed (2026-12-28, `T-17844/06-aspd/drive.txt`).
- **Three identities; keep them apart.** Deployed = `selectedRelease.releaseId` (active.json). Served =
  `serving.release` / `frontDoor.publicRelease` (raspd reads `release.json` at `--release-root`) and
  `frontDoor.bunRelease` (Bun's compiled-in identity, which Bun checks against the root at startup). Code identity of
  the public listener = `frontDoor.publicFrontDoor.sourceCommit` (compiled into `bin/raspd`; raspd does not check it
  against the release), also `version.frontDoor.sourceCommit` over the socket. The signing identity is only in the
  activation record and `codesign -dv <ns>/bin/<prog>`. `just install`'s post-check reads only
  `runningEqualsSelected` and `serving.release.sourceCommit`. On 2026-12-28 all three named d4ee2111
  (`asp-d4ee21115f48-20261227T183742Z-7a536c`, fixed, sole), three commits behind HEAD.
  `aspd-service.ts` runs from the checkout, so its changes apply to any installed release at once; raspd's need a new one. Another seat's `just install` can move them mid-pass (it
  did at 10:04Z on 2026-11-02); re-read status at the end of a pass before quoting the deployed release
  (`T-12763/06-aspd/drive.txt`, `live/system-aspd-final.txt`).
- `$CTX` for the catalog is feature 4's evaluation-context file; over the socket the same agents come back as from
  `asp agents catalog`, from both the system and the scratch daemon: 27 on 2026-12-28 (muse added), 26 on 2026-12-21
  (`T-17844/06-aspd/drive.txt`).
- **The system namespace is sole and supervised** (every activation since asp-6c4b50bb at 2026-12-17T05:10Z records
  `role: sole`, `activations.ndjson`; fronted from 2026-10-26 until then). Only `com.praesidium.raspd` is loaded, execing
  `<ns>/bin/raspd` with `--release-root`; the `com.praesidium.aspd` plist is gone and `run/` holds no `aspd-bun.sock`.
  `<ns>/bin/aspd` is still copied and signed. Check `git merge-base --is-ancestor <commit> <serving sourceCommit>` before
  crediting a change to the system daemon. The pid to compare before and after a drive is `frontDoor.raspdLaunchdPid`
  (`launchdPid` and `runningProcess` are null), plus the kernel record (`T-17076/06-aspd/drive.txt`).
- **Never `supervise` a scratch namespace.** Nothing checks whether a label is in use: with `com.praesidium.aspd` it
  would overwrite the system plist with the scratch launch script, and the next system activation or a scratch
  `stop` (a `bootout` of that label) would hit the system daemon. A unique label still registers a real RunAtLoad +
  KeepAlive job, and `stop` leaves its plist behind. Prove supervision with the unit test, or drive it with a
  scratch `HOME` (the plist lands in `$HOME/Library/LaunchAgents`), `PRAESIDIUM_LAUNCH_SHIM` set to the real shim, and
  a stub `launchctl` first on PATH that runs the plist's ProgramArguments into its StandardOutPath. On macOS a
  systemd-looking name (`foo.service`) on an unsupervised namespace still selects launchd and registers a real job;
  only a pre-seeded systemd `config.supervisor` picks systemd. Keep the scratch
  socket path under 104 bytes (`T-11719` artifacts). Fronting a scratch namespace is safe unsupervised with an isolated `HOME` (the raspd label
  is used only when supervised; see the first Gotcha); a supervised scratch with the default label would collide with `com.praesidium.raspd`.
- **No legacy release is left on the system namespace or the default build root.** A pre-c9f35e8f release survives at
  `~/praesidium/var/asp-release-builds/asp-61486292ffee-20260929T233520Z-570989`. It has no raspd, so use it as `$LEGACY`
  only while the namespace is direct (2026-11-16: `legacy-release`, one fallback line, `T-13644/06-aspd/drive.txt`).
  Otherwise build one in a scratch clone at a commit before c9f35e8f. **No pre-sole release with raspd survives**:
  the 16 system releases on 2026-12-28 all list `raspd.sole/v1`. On a fronted namespace the legacy release refuses first (`namespace is fronted and
  release … does not contain raspd`), so the "sole-enable refuses on a pre-sole release" leg is out of reach: a build from
  before a7bc2bf7 has no `--kernel-root` (d6417322 added it), so its raspd should exit on the flag aspd-service now passes
  (source).
- To exercise reclamation, put a private HRC at `<root>/run/hrc` and at least two installed releases older than the
  newest three beside it (a stub HRC and empty planted directories do for the keep and remove rules): one that HRC lists for an archived runtime and one it does not. Only the second may go, and
  the first must still run `evidence-read`.
- A scratch activation in fixed mode writes and signs `<ns>/bin/*` inside the scratch, with no system write
  (2026-11-02, `T-12323/06-aspd/drive.txt`, when it signed ad hoc). It looks for the signing keychain under
  `$HOME`, so with the khome wrapper it signs ad hoc (`signingIdentity: "-"`, 2026-12-07); with the real `HOME` it
  signs as the node identity.
- An unsupervised namespace logs to `<logDir>/aspd-<releaseId>-<startedAt>.log`, not `aspd.log`; `logDir` is
  `config.logDir` (`aspd-service.ts log-dir`), default `<ns>/logs`. The system namespace's is `~/praesidium/var/logs/agent-spaces`: `raspd.log` is the public listener's
  request log (`listener: raspd`, `servedBy: native|bun`, `relay`, `fallback`, `phases`) and `aspd.log`
  was Bun's request log on `aspd-bun.sock` (last written 2026-12-16, before the system went sole; the collective L4 job
  rotates it, aspd does not) and `aspd.err.log` Bun's supervisor output; `~/praesidium/var/aspd/logs/` holds only stale files from before
  T-11719. A fronted namespace adds `raspd.log` and `raspd.err.log` in the same `logDir`.
- An unknown method is answered `-32601` and has a canonical `rpc.request` line, but no legacy `request.answered`.
  Params refusals have both; legacy outcome remains `error:INVALID_ASPC_COMMAND`.
- Grep the request log a moment after the call. Both sinks flush every 250 ms by default
  (`harness/aspc-facade/src/aspd/log.ts#createAspdFileLog`, `crates/raspd/src/logs.rs#Log.open`), so a grep in
  the same second can miss the refusal's `error:INVALID_ASPC_COMMAND` line (2026-10-05, `T-10364/06-aspd/drive.txt`).
  The system `aspd.log` and `raspd.log` held 0 non-JSON lines on 2026-11-02 (the prefixed pre-T-11829 lines have
  rotated out).
- `aspc --help` is "Unknown command"; run `aspc` bare for usage.
- Never activate, restart, stop or `supervise` the system namespace. `just install` in the canonical checkout
  activates it (any seat may run that): it now also re-copies and re-signs `var/aspd/bin/*` and restarts the
  `com.praesidium.raspd` job (the only one in sole). Standalone activation is Mable primary's.

## Proven when

The system status shows `role: sole`, `runningEqualsSelected: true`, `frontDoor {mode: sole, bunSocketExists: false}`
with 13 native ops, `runningProcess` and `launchdPid` null, and a `serving.release.sourceCommit` that `git log` resolves
and equals `version.frontDoor.sourceCommit` (`role: sole`); hello and catalog answer over the socket, the refusals carry
their codes, and `raspd.log` shows the catalog call and the unknown method both `servedBy: native` (the unknown method
`relay: refused`; 0 `bun` lines since the last rotation, 5091 native on 2026-12-28). The scratch
namespace, run with an isolated `HOME`, logs `releases.reclaim-skipped` (or `reclaimed` with a stub HRC beside it) after each activation and goes unavailable → activated on a fixed-exec release (`role: direct`,
`executableMode: fixed`, ad-hoc `com.praesidium.aspd` copy, `--release-root`) → sole-enable refused → fronted (13
native ops, catalog `servedBy: native`) → sole-enable refused on a pre-sole release → sole (no Bun socket,
`runningProcess` null, unknown method refused natively) → the sole-mode refusals → fronted from sole → direct →
activated on a pre-c9f35e8f release (`legacy-release`, one fallback line, in-place launcher) → stopped → `not
running`. Across all of it the system raspd pid and the system kernel record's pid and mtime (or its absence) are unchanged. The
system raspd plist's ProgramArguments start with `praesidium-launch` and carry `ProcessType` `Interactive`, and the aspd-service unit
tests pass (24, none on systemd). With a stub `systemctl` and a pre-seeded systemd supervisor, `supervise` writes the
unit and calls `enable --no-reload` then `daemon-reload`, `status` shows `enabled: true` and no `launchdPid`, a
second unit name refuses `already supervised by`, and no LaunchAgent appears. An invalid worker policy refuses at the
verb and at `activate` with the daemon's pid unchanged. Each scratch raspd's record sits under its own `<ns>/kernel`, and a
second raspd on a held mount serves aspc without a kernel.

Driven 2026-12-28 against system release asp-d4ee21115f48-20261227T183742Z-7a536c (sole, read-only) and scratch namespaces
holding that release, legacy 61486292 and a build of HEAD 25aebfe8, through `T-17844/06-aspd/svc.sh` (`env -i`,
`HOME=<scratch>/khome`) and `svc-systemd.sh` (T-17844): `var/wrkq-artifacts/T-17844/06-aspd/drive.txt`,
`activate-{sole-cap,legacy}.json`. The system raspd pid (53502) and kernel record (mtime 1798396746) held throughout;
the base legs' khome record reads fail there because the record moved to `<ns>/kernel`. Not driven: the sole-enable
refusal on a pre-sole release (see Gotchas; legacy refuses earlier, on the fronted precondition), a live
`supervise` (see Gotchas), a signing failure (the namespace would stay stopped on the old selection; source
`scripts/aspd-service/daemon-launch.ts#prepareActivatedExecutables`), a scratch raspd with the real `HOME`, a Windows deploy,
the worker-policy rollback, `log-dir`, `build-aspd-pilot-client`, `compileHarnessInvocation` against aspd (it needs a
full v2 compile request), and `aspc manifest|verify-release` (they need a request file and a corpus). Linux-only
(`T-14890/sources/06.md`): real systemd units and boot enablement, unsigned activation, raspd's Linux paths. Source only
(`T-17076/sources/06.md`): the raspd compile changes listed under Sub-features. Source only since
`T-16552/sources/06.md`: native refusals for `inspectRuntimePlacement` (9a932790), concurrent prompt exec sections
(ff5d3168), model families in raspd (cdb37e3d), and `input_schema` refusals on the cardo mount before dispatch (1fb2805e;
conform-aspd covers them). Source only since earlier passes
(`T-15950/sources/06.md`, `T-14445/sources/06.md`): `config.wrkqEndpoint` and raspd's project-registry fallback,
`listener: aspd` lines from `cardo aspd` calls, `rpc.request`'s `fallbackDetail`, `code`, `message` and `relay:
upstream_failed`, a `parse_error` frame's op `unmatched`, and Antigravity compiles being raspd-native.
