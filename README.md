# Agent Spaces

Every agent deserves to have its own private space, isolated from all the chaos that is your twelve .claude/.codex/.gemini directories.  This project aims to solve that dilemma.

Compose reproducible Claude Code environments from reusable capability modules.

Agent Spaces lets you define **Spaces** (versioned bundles of commands, skills, agents, and hooks) and compose them into **Run Targets** for your projects. At runtime, `asp run` materializes spaces into Claude Code plugin directories and launches Claude with everything wired up.  It turns off default settings by default (enable with --inherit flags).

The repo is currently split into a config-time layer (`spaces-config`), a harness-agnostic runtime layer (`spaces-runtime`), a run-time execution/orchestration layer (`spaces-execution`), harness-specific adapters, the public `agent-spaces` client API, and the standalone `agent-scope` package for semantic scope/session addressing.

## The v2 Runtime Model

The v2 runtime model separates agent-local state from project-local state:

- **`agentRoot`** (`<agentsRoot>/<agentId>/`) owns reserved runtime files — `SOUL.md` (required), optional `HEARTBEAT.md`, `agent-profile.toml` — plus agent-local `spaces/<id>/`.
- **`projectRoot`** owns `project-agents.toml` and project-local `spaces/<id>/`.
  `asp-targets.toml` is its old name; see the [architecture brief](docs/architecture-brief.md#core-concepts).
- **`agentsRoot`** (default `~/praesidium/var/agents`, override via `ASP_AGENTS_ROOT` or `agents-root` in `$ASP_HOME/config.toml`) hosts agent homes and shared spaces under `<agentsRoot>/spaces/`. Projects can additionally declare an `agents-root` key in `project-agents.toml` to layer project-local agent homes over the canonical root.

Root-relative refs (`agent-root:///`, `agents-root:///`, `project-root:///`) address files inside those roots with escape-safe resolution. Target-based v1 flows still work; new APIs are shaped around explicit roots and frontend-aware runtime placement.

## Quick Install

```bash
# Clone and build
git clone https://github.com/lherron/agent-spaces.git
cd agent-spaces
bun install
bun run build

# Add to PATH (or create alias)
export PATH="$PATH:$(pwd)/apps/cli/bin"
```

## Hello World

```bash
cd your-project
asp init        # creates project-agents.toml with a dev target composing space:defaults@dev
asp install     # resolve and materialize bundles under ASP_HOME
asp run dev --harness claude   # launch Claude with the composed spaces
```

You can also run a local space directory directly, no project setup required:

```bash
asp run ./path/to/my-space --harness claude
```

## Core Concepts

**Space** — A reusable capability module containing Claude Code plugin components: commands, skills, agents, hooks, and MCP server configs. Spaces live in one of three places: shared under `<agentsRoot>/spaces/<id>/`, project-local under `<projectRoot>/spaces/<id>/`, or agent-local under `<agentRoot>/spaces/<id>/`.

**Run Target** — A named composition profile defined in your project's `project-agents.toml`. Specifies which spaces to compose for a particular workflow (e.g., `frontend`, `backend`, `architect`), plus harness selection, priming prompts, and per-harness overrides.

**Agent** — A durable identity rooted at `<agentsRoot>/<agentId>/`: `SOUL.md`, `agent-profile.toml`, agent-local spaces, and memory. Targets and scopes bind agents to projects at run time.

**Space refs** — `space:<id>@dev` resolves from the shared agents-root spaces; `space:project:<id>` from the project; `space:agent:<id>` from the agent root; `space:path:<path>@dev` from an explicit path. (Git-registry selectors — dist-tags, semver ranges, `git:<sha>` pins — still parse for legacy lockfiles but the git-backed registry workflow is retired.)

## Harnesses

`asp run` supports multiple harnesses via `--harness`:

- `agent-harness` (default): the in-house Pi-based harness. It runs only targets that have an agent profile.
- `claude`: Claude Code CLI
- `codex`: OpenAI Codex CLI
- `muse`: Muse CLI

`asp harnesses` lists them with the models each one supports.

## Project Setup

Create `project-agents.toml` in your project root:

```toml
schema = 2

[targets.default]
description = "Default development environment"
compose = [
  "space:defaults@dev",          # shared space from the agents root
  "space:project:my-helpers",    # project-local space in ./spaces/my-helpers/
]
priming_append = """
## Project notes for the agent
"""
```

Then run:

```bash
asp install    # Resolve and lock dependencies
asp run default --harness claude # Launch Claude with composed spaces
```

### Giving agents a project skill

Put the skill in the project's `agent-skills/` folder:

```
agent-skills/<skill>/SKILL.md
```

Every agent seat that starts in the project has it, on every harness. It needs no `space.toml`, target or manifest entry. An agent that composes no spaces, such as tabularasa, gets no project skills.

When two skills share a name, the agent's own copy wins, then the project folder's, then a composed space's. A project can therefore replace a shared skill by reusing its name.

To remove a skill from one agent in one project, name it in that agent's `agent-profile.toml`, under the project's id:

```toml
[exclude_skills_by_project]
hemostat = ["blood"]
```

This removes the skill whatever its source: the project folder, a space or the agent's own `skills/`. The rest of the space stays. A name that matches nothing gives a compile warning.

Both take effect when a seat next starts. `asp run`, `asp describe`, `asp explain` and the Codex desktop overlay don't read either one.

Use a project space and a target instead when only one agent should have the skill, or when it comes with commands, hooks or MCP servers. A target named after an agent applies to that agent's seats in this project:

```
spaces/my-helpers/space.toml
spaces/my-helpers/skills/<skill>/SKILL.md
```

```toml
[targets.clod]
compose_mode = "merge"   # add to the agent's own spaces; without it, compose replaces them
compose = ["space:project:my-helpers"]
```

A skill an agent needs in every project goes in `<agentRoot>/skills/<skill>/SKILL.md`.

## Commands Overview

| Command | Description |
|---------|-------------|
| `asp run <target>` | Launch a coding agent with composed spaces |
| `asp agent <scope> <mode>` | Placement-driven agent execution (query/heartbeat/task/maintenance) |
| `asp init` | Create a new `project-agents.toml` |
| `asp install` | Resolve targets and generate lock file |
| `asp build` | Materialize plugins without launching |
| `asp add` / `asp remove` | Modify target composition |
| `asp upgrade` / `asp diff` | Update lock pins / preview pending lock changes |
| `asp describe` / `asp explain` | Show composed capabilities / resolution graph and load order |
| `asp lint` | Detect conflicts and issues; `--hygiene` runs agent-hygiene lint |
| `asp list` / `asp path` | List targets and spaces / print a space's path |
| `asp doctor` / `asp gc` | Check system health / collect garbage |
| `asp harnesses` | List available harnesses and their status |
| `asp self` | Introspect this agent's runtime launch, prompts, and memory |
| `asp resources plan` | Compile an agent-authored runtime resources plan |
| `asp token-rent` | Price resident system-prompt sections against real run frequency |

Run `asp --help` or `asp <command> --help` for the current CLI syntax.

## Run Modes

```bash
# Project mode: run a target from project-agents.toml
asp run frontend

# Global mode: run a shared space directly (no project needed)
asp run space:my-space@dev

# Dev mode: run a local space directory
asp run ./path/to/my-space

# Scope mode: placement-driven execution for a known agent
asp agent alice@demo:T-1 task --prompt "triage the failing build"
```

## Documentation

- [Architecture brief](./docs/architecture-brief.md) — Repository ownership and launch boundaries
- [Scope and environment fixtures](./contracts/agent-scope/conformance/README.md) — Scope grammar and who writes each launch variable
- [docs/hook-timings.md](./docs/hook-timings.md) — Local pre-commit/pre-push timing telemetry and reporting
- [Documentation catalog](./docs/README.md) — Contracts and operating guides
- [spaces/agent-spaces-manager/commands/space-authoring.md](./spaces/agent-spaces-manager/commands/space-authoring.md) — Space authoring guide (generated from `<agents-root>/spaces/agent-spaces-manager` by `just sync-manager-space`)

## Package Layout

```text
contracts/  # Protocols and shared cross-plane types
core/       # Configuration and runtime foundations
drivers/    # Execution and provider adapters
compiler/   # Agent-space and ASPC compilers
harness/    # Broker and facade processes
apps/       # Public CLI, turn runner, and CLI utilities
```

`agent-scope` owns the canonical identity vocabulary:

- `ScopeRef`: canonical address such as `agent:alice:project:demo:task:T-1:role:reviewer`
- `ScopeHandle`: shorthand such as `alice@demo:T-1/reviewer`
- `SessionRef`: `{ scopeRef, laneRef }`
- `SessionHandle`: shorthand such as `alice@demo:T-1/reviewer~planning`

## Requirements

- [Bun](https://bun.sh/) >= 1.0
- [Claude Code](https://claude.ai/code) CLI installed and accessible
- [OpenAI Codex](https://developers.openai.com/codex/cli/) CLI for `--harness codex` runs
- Pi SDK (`@mariozechner/pi-coding-agent`) for `--harness pi-sdk` runs

## License

MIT
