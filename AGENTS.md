## Build & Run

Agent Spaces (ASP) composes spaces into executable agent environments in a Bun
monorepo. Use `just` for project recipes. See the [workspace map](docs/architecture-brief.md#layers)
and [documentation index](docs/README.md).

## Build & deploy

Read `~/praesidium/build_deploy_guide.md` before building, installing, or
promoting ASP, HRC, or ACP. Use the guide's deployment and status recipes for
fleet promotion.

Read the [install and publication contract](docs/standalone-asp-releases.md#canonical-install-and-package-publication)
before installing, publishing, or syncing. Push before `just install`. On the
main checkout it publishes a coherent ASP package set, synchronizes HRC by
default, and activates the configured system aspd. ACP pins its producers
separately. Linked worktrees publish in isolation by default.

HRC install and activation are separate steps. Before installing HRC to pick
up a newer ASP tuple, verify that `pull-deps` advanced HRC's `bun.lock`.
After an authorized HRC activation, confirm the expected revision and
`runningEqualsInstalled`. Use the [namespaced service runbook](docs/aspd.md#current-service-operations)
for standalone aspd operations.

## Codex Overlay

Edit Codex-facing agent defaults in `~/praesidium/var/agents/`. Generated Codex
homes and materialized bundles are outputs. After changing Stella's agent
sources, apply the desktop overlay from this checkout with `just overlay-codex`.

## Validation

Only run tests after modifying workspace package files and after manually
testing if possible. Run `just verify <module>` for what you changed, narrowed to
one driver with a filter (`just verify raspd:muse`); without a module it refuses and
lists the choices. CI runs `just verify all` after each push, so don't run it here.
`just verify-cancel` stops a running gate.

- Follow the [closeout evidence guide](docs/closeout-evidence.md) for the
  surface changed. Run the [broker matrix](docs/closeout-evidence.md#harness-broker-matrix)
  from a clean Ghostty terminal for harness-broker changes.
- Run the appropriate pack smoke for packaging changes. The closeout guide
  routes cross-repo export changes and [CLI package changes](apps/cli/AGENTS.md).
- Use the [CLI dry-run smoke](docs/closeout-evidence.md#cli-dry-run-smoke) for
  `asp run` changes. Use a writable `ASP_HOME`. The smoke takes its input from
  the fixture space because `asp run` has no `--prompt` flag.
- Follow the [Pi harness instructions](drivers/harness-pi/AGENTS.md) when
  working with Pi.

Every ASP owner-surface change must state in its delivery evidence
"projected in the praesidium kernel or declared human-only".
Include the concrete `prae describe <type>` or document readback showing the
changed field or operation. For human-only coverage, cite the explicit ruling
and scope.

## Broker Injection Doors

Steer joins a running turn or starts an idle turn. Enqueue requests a later
turn. Preserve idle turn creation in specs.

Callers choose steer by intent, regardless of seat state. The broker owns
landing, holds, and refusal handling. HRC and mail delivery must send steer
without a caller-side hold or steer-to-enqueue fallback. Investigate any
refusal outside the [steer rule](architecture/INVARIANTS.md)
as a broker defect.

## Repo Boundaries

ASP may compile placement policy and task defaults as intent. HRC's binding
registry and local placement ledger remain authoritative. ASP must not infer
node identity from a host or mutate established placement.

`asp run` must surface errors immediately and throw explicit errors for
invalid states.
