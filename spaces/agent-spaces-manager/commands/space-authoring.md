# Space Authoring Guide

Comprehensive guidance for creating and maintaining Agent Spaces, including multi‑harness layouts.

## Usage

Run this command when you need a complete reference for authoring spaces, including structure, manifests, hooks, extensions, composition, and troubleshooting.

## When to Use

Use this guide when:
- Creating a new space from scratch
- Adding components (commands, skills, agents, hooks, extensions)
- Structuring a space for maintainability
- Composing spaces into project targets
- Debugging space-related issues
- Adopting multi-harness layouts

## Core Concepts

### What is a Space?

A Space is a reusable capability module stored as a plain directory. Shared spaces live under the shared spaces root (`<agents-root>/spaces/<id>/`) and compose as `space:<id>@dev`; project and agent spaces live under `<projectRoot>/spaces/` and `<agentRoot>/spaces/`. A space materializes into harness-specific artifacts at runtime.

Key properties:
- **Live from disk**: Composition reads the space directory directly; there is no registry, tag or publish step
- **Composable**: Multiple spaces combine into run targets
- **Self-contained**: Each space is an independent capability module

### Multi-Harness Layout (agent-harness vs Claude)

The canonical harnesses are `agent-harness` (Pi-based, the default), `claude`, `codex` and `muse`.

| Component | agent-harness | Claude | Notes |
|-----------|---------------|--------|-------|
| `commands/` | ❌ | ✅ | Claude slash commands (Codex maps them to prompts) |
| `agents/` | ❌ | ✅ | Claude subagents only |
| `skills/` | ✅ | ✅ | Shared Agent Skills standard |
| `hooks/hooks.toml` | ✅ (bridge) | ✅ (translated) | Preferred multi-harness format |
| `hooks/hooks.json` | ❌ | ✅ | Claude-only format |
| `mcp/` | ❌ | ✅ | Claude MCP servers |
| `extensions/` | ✅ | ❌ | agent-harness tools (TypeScript) |

### Space Structure (Multi-Harness Superset)

```
spaces/<space-id>/
├── space.toml              # Manifest (required)
├── commands/               # Claude: slash commands
├── agents/                 # Claude: subagents
├── skills/                 # Shared skills (Agent Skills standard)
├── hooks/                  # Hook configs + scripts
│   ├── hooks.toml          # Multi-harness hooks (preferred)
│   ├── hooks.json          # Claude-only hooks (optional)
│   └── scripts/
├── mcp/                    # Claude: MCP servers
├── extensions/             # agent-harness: TypeScript extensions
├── scripts/                # Shared scripts
└── shared/                 # Shared assets
```

**Claude-only spaces** can omit `extensions/` and `[pi]`.
**agent-harness-only spaces** can omit `commands/`, `agents/`, and `mcp/`.

### space.toml Manifest

Required fields:
```toml
schema = 1
id = "my-space"          # Kebab-case identifier
```

Optional fields (common):
```toml
version = "1.0.0"        # Manifest version (informational; nothing resolves by it)
description = "..."      # What this space does

[plugin]
name = "my-space"        # Claude plugin name override
version = "1.0.0"        # Claude plugin version override
description = "..."      # Plugin description override
license = "MIT"          # License identifier
keywords = ["tools"]     # Keywords for discovery
homepage = "https://..."  # Homepage URL
repository = "https://..." # Repository URL

[plugin.author]
name = "Author Name"
email = "author@example.com"
url = "https://..."
```

Settings fields (Claude):
```toml
[settings]
model = "sonnet"          # use model aliases, not pinned versions

[settings.permissions]
allow = ["Bash(npm test:*)"]
deny = ["Bash(rm -rf:*)"]

[settings.env]
NODE_ENV = "development"
```

Multi-harness fields:
```toml
[harness]
supports = ["agent-harness", "claude", "codex"]

[claude]
model = "sonnet"
mcp = ["mcp/custom.json"]  # explicit MCP config paths

[pi]                       # agent-harness settings
extensions = ["extensions/example.ts"]

[pi.build]
bundle = true
format = "esm"
target = "bun"
external = ["some-native-dep"]
```

Dependencies:
```toml
[deps]
spaces = ["space:base-tools@dev"]
```

### Multi-Harness Minimal Example

```
my-space/
├── space.toml
├── commands/
│   └── build.md
├── extensions/
│   └── lint.ts
└── skills/
    └── code-review/
        └── SKILL.md
```

```toml
schema = 1
id = "my-space"
version = "0.1.0"

[plugin]
name = "my-space"

[harness]
supports = ["agent-harness", "claude"]

[pi]
extensions = ["extensions/lint.ts"]
```

## Guidelines

### Naming Conventions

1. **Space IDs**: kebab-case, lowercase
   - Good: `frontend-tools`, `code-review`, `api-testing`
   - Bad: `FrontendTools`, `code_review`, `API-Testing`

2. **Commands** (Claude): verb-noun or descriptive kebab-case
   - Good: `run-tests`, `create-component`, `analyze-code`
   - Bad: `tests`, `RunTests`, `component_creator`

3. **Skills** (shared): domain-focused kebab-case
   - Good: `typescript-expert`, `react-patterns`, `api-design`

### Component Guidelines

**Commands (Claude)**:
- One clear purpose per command
- Document parameters and examples
- Use fully-qualified references: `/plugin:command`
- Include execution steps

**Skills (shared)**:
- Focus on domain expertise
- Include "when to use" triggers
- Provide concrete examples
- Document best practices and gotchas

**Hooks**:
- **Reference**: Always consult https://docs.anthropic.com/en/docs/claude-code/hooks for the latest hooks documentation
- Prefer `hooks/hooks.toml` for multi-harness (harness-agnostic format)
- Use `${CLAUDE_PLUGIN_ROOT}` in Claude hooks.json paths
- Keep scripts fast (<5 seconds)
- Handle errors gracefully (exit 0) - hooks should never fail
- Make scripts executable
- **hooks.toml abstract events**: `pre_tool_use`, `post_tool_use`, `post_tool_use_failure`, `session_start`, `session_end`, `stop`, `notification`, `user_prompt_submit`, `permission_request`, `subagent_start`, `subagent_stop`, `pre_compact`
- **Claude events**: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `SessionEnd`, `Stop`, `Notification`, `UserPromptSubmit`, `PermissionRequest`, `SubagentStart`, `SubagentStop`, `PreCompact`

**Extensions (agent-harness)**:
- Use TypeScript modules that register tools
- Keep dependencies explicit
- Prefer small, composable tools

### Change Workflow

There is no publish, tag or version-bump step. A shared space is live as `space:<id>@dev` as soon as its files are on disk:

1. Make changes to space content under `<agents-root>/spaces/<id>/`
2. Validate: `/agent-spaces-manager:validate-space`
3. Re-run `asp install` (or `asp run`, which refreshes) in consuming projects
4. Commit the change in the agents repo so other checkouts get it

Every consumer sees an edit on its next install, so treat removing commands/skills or changing their behavior as a breaking change for every target that composes the space.

## Common Patterns

### Layered Spaces

Base space with core functionality, specialized spaces depend on it:

```
base-tools/          # Shared utilities
├── space.toml
└── commands/
    └── common.md

frontend-tools/      # Depends on base
├── space.toml       # deps.spaces = ["space:base-tools@dev"]
└── commands/
    └── build-ui.md
```

### Feature Toggles via Composition

Instead of configuring features, compose different spaces:

```toml
# project-agents.toml
[targets.minimal]
compose = ["space:core@dev"]

[targets.full]
compose = [
  "space:core@dev",
  "space:advanced-features@dev"
]
```

### Multi-Harness Run

Targets are harness-agnostic. Choose a harness at runtime:

```bash
asp run dev --harness claude
asp run dev --harness codex
```

The default `agent-harness` runs only agent targets with a validated agent profile; run dev targets, space refs and space paths with `--harness claude` or `--harness codex`.

Use `asp harnesses` to check which harnesses are available on your system.

## Troubleshooting

### Common Issues

1. **Space manifest not found**
   - Verify space ID matches the directory name exactly
   - Check `<agents-root>/spaces/<id>/space.toml` exists (`asp repo status` shows the resolved root)
   - For `space:project:<id>`, check `<projectRoot>/spaces/<id>/space.toml`

2. **Install fails on a selector**
   - `@stable`, dist-tags, semver ranges and `git:` pins are retired
   - Use `space:<id>@dev` or bare `space:<id>`

3. **Hooks not running**
   - Check hooks.toml or hooks.json syntax
   - Verify scripts are executable
   - Check for `${CLAUDE_PLUGIN_ROOT}` in paths
   - Look for W203, W204, W206 warnings

4. **Command collisions**
   - Use fully-qualified names: `/plugin:command`
   - Rename conflicting commands
   - Consider if spaces should be combined

### Validation Commands

```bash
# Lint a target that composes the space (lint takes a target, not a path)
asp lint <target>

# Explain resolution
asp explain <target>

# Check plugin structure (prints the materialized plugin directories)
asp build <target> --output ./debug-plugins --harness claude
```

## Best Practices

1. **Single Responsibility**: Each space should have a focused purpose
2. **Document Everything**: Commands, skills, and agents need clear docs
3. **Test Locally First**: Use `asp run <path> --harness claude` (or `codex`) before composing a space into shared targets
4. **Change Carefully**: Edits are live for every consumer on its next install
5. **Minimize Dependencies**: Only depend on what you need
6. **Fully-Qualified References**: Always use `/plugin:command` format
