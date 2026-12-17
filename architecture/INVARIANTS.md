# agent-spaces invariants

Rules that still bind and that code, types, tests and the guides do not show. One line each, 25 lines at most. How to work in this repository is in [AGENTS.md](../AGENTS.md).

- A caller chooses steer by what it wants, never by what state the seat is in. A steer to any live seat lands, and the broker does the waiting. It refuses only a seat that is ending or gone, a request for a fresh context, a denial by the host, a Claude Desktop session in bypass-permissions mode, or a failed write (Lance, 2026-11-17 and 2026-11-23).
- Activating a release never changes or deletes an installed one. An archived conversation is still read with the release that ran it, so removing one needs proof from HRC that no live, kept or archived conversation uses it.
- A Codex home holds conversation history and is not a cache. Nothing deletes one until its session files are archived and the archive is checked.
- Only HRC acknowledges broker events. The broker may drop what has been acknowledged, so a second consumer that acknowledges would lose HRC's history.
- A stored conversation is reported missing only when the exact home recorded for it was searched. Anything less is unknown, and a missing conversation is never replaced by a fresh one without saying so.
- A caller's `dispatchEnv` goes to the process it starts. It never reaches prompt rendering, prompt commands or the environment hash, because prompts are stored and shown.
- `identity.project` reads stored rows for display. Anything a caller sends goes through a strict scope parser that can refuse it.
- A compile that fails while writing is not rolled back. Every writer must leave state that the next compile recognises as unfinished and redoes.
- raspd decides how a compile behaves. The TypeScript compiler is frozen and may differ; a deliberate change goes into raspd with its recorded cases in the same commit.
- A turn starts on evidence from the harness. `pi-tui-tmux` may open one on delivery alone, so a turn there may never have reached the model (Lance accepted this, 2026-09-01). `pi-sdk` does the same but can't be selected. No other driver may.
- `agent-harness` speaks only the standard broker protocol. HRC gets no code, protocol or planning of its own for it.
- The Codex Desktop broker belongs to the app session that joined. HRC never hosts or starts it (Lance, 2026-09-17).
