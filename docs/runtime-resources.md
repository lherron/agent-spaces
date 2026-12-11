# Agent-authored runtime resources

## Ownership

Agent directories declare the event hooks and external channel bindings they
want. ASP reads and validates those files and compiles a deterministic plan
with `core/config/src/resources/compiler.ts#compileResourcesPlan`; `asp
resources plan <agent> --project <project>`
(`apps/cli/src/commands/resources/index.ts`) prints it. The plan describes
the projections the agent wants and records where each came from. Compiling
writes to no operational store.

Two resource directories are read:

| Directory | Resource kind | Projection table |
| --- | --- | --- |
| `channels/` | `interface-binding` | `interface_bindings` |
| `event-hooks/` | `event-hook` | `jobs` (an ACP job with an event trigger) |

Bare `hooks/` is reserved for harness and shell hooks, so resource discovery
can tell an ACP subscription from a harness hook without running either one.
`core/config/src/resources/compiler.ts#discoverResourceFiles` refuses a
resource file under `hooks/`.

## No applier today

ACP was the intended owner of the operational rows and of the apply, status
and reconcile surfaces. agent-control-plane 7591fe4 (2026-12-02, "Retire ACP
jobs runtime and operator surfaces") deleted the jobs store, the
managed-resource apply orchestrator, its routes and the `acp admin
managed-resource` CLI. What remains is the interface store's managed-binding
provenance (`packages/acp-interface-store/src/managed-resources.ts`:
`applyManagedBinding`, `detectBindingDrift`, `disableManagedBinding`), which
nothing calls.

So a plan is compiled and nothing applies it. Event-hook projections target a
`jobs` table that no longer exists, and files under an agent's `channels/` or
`event-hooks/` have no runtime effect.

## Provenance in the plan

`managedBy: agent-directory` marks a managed plan and its projections. The
source owner scope, resource kind and resource name identify a declaration;
the projection id is `agent-directory:<ownerScopeRef>:<kind>:<name>`. Each
projection also carries its source path and the row it targets.

`core/config/src/resources/compiler.ts#resourceProjection` computes two
hashes:

- `sourceHash` hashes the normalized parsed source, so formatting-only edits
  leave it unchanged.
- `desiredProjectionHash` hashes the canonical shape of the desired row, so a
  store can compare it with its operational row without rereading source
  files.

## Checks at compile time

ASP refuses malformed source, unsupported paths and cross-owner targets while
compiling the plan, naming the offending file. A channel binding must name a
target agent and project, and both must be the owner's (`CROSS_OWNER_TARGET`,
`#assertSameOwnerTarget`); an event hook's target defaults to the owner, and an
agent or project it names must be the owner's (`CROSS_OWNER_EVENT_HOOK`,
`core/config/src/resources/compiler.ts#assertSameOwnerEventTarget`). Checks
that depend on deployed inventory, such as whether a named gateway exists,
were left to the applier.
