# T3 Architecture (MVP)

## Overview

T3 is a local-first Node.js application with a small HTTP+SSE server and a static command-center UI.

- **Server**: Node.js (ESM), no external runtime dependencies.
- **DB**: SQLite via built-in `node:sqlite` (`DatabaseSync`).
- **UI**: static HTML/CSS/JS served by the same Node process.
- **Realtime**: Server-Sent Events (`/api/events`) for live updates.
- **CLI integration**: adapter layer spawning real local CLIs (`codex`, `claude`, `agy`).

## Modules

### `src/server/`
- `start.js` - boots DB, store, registry, orchestrator, HTTP server.
- `index.js` - API routes + static file serving + SSE.

### `src/core/`
- `config.js` - default settings and original agent definitions.
- `registry.js` - agent registry, detection refresh, clone lifecycle.
- `orchestrator.js` - T3 CEO planner/executor, messaging, memory writes, task runs.
- `policy.js` - dangerous-command detection and memory sanitization.
- `events.js` - in-process event bus for SSE.
- `utils.js` - CLI detection, redaction, helpers.

### `src/adapters/`
- `base.js` - shared adapter: detect/version/help probe, process spawn, timeout, output capture/redaction.
- `codex.js` - Codex CLI adapter (`codex exec ...`).
- `claude.js` - Claude Code adapter (`claude -p ...`).
- `agy.js` - Antigravity adapter (`agy --print ...`).

### `src/db/`
- `db.js` - schema + migrations/columns.
- `store.js` - data access layer (agents, tasks, runs, memories, messages, audits, settings).

### `public/`
- Command Center UI (dashboard, fleet, clones, CEO workspace, brain, comms, tasks, settings).

## Data model (SQLite)

- `agents` - originals + clones (type, parent_id, status, config, capabilities).
- `tasks` - objective, plan JSON, status, result/error.
- `task_runs` - per-step execution records (agent, prompt, output, exit code).
- `memories` - shared second brain entries (category, tags, source, version, approval/confidence).
- `messages` - communication bus messages.
- `audits` - audit log.
- `settings` - persisted runtime settings overrides.

## Orchestration flow (MVP)

1. User submits objective (`POST /api/tasks`).
2. T3 builds a plan (single/parallel/review) based on requested agents or keyword heuristics.
3. Safety policy marks dangerous objectives for approval when enabled.
4. Task is stored; optional shadow clones are created (independent agent records/sessions).
5. Executor runs ready steps:
   - resolve agent -> adapter -> spawn real CLI
   - capture stdout/stderr/exit code/timeout
   - post structured messages to bus
   - write safe discovery memory entries
6. Consolidation step produces final T3 output.
7. Task summary is stored in shared memory.

## Shadow clones

- Clones are **DB agent records** with `type=clone`, `parent_id`, inherited config/capabilities.
- Each clone gets independent status/history and can be removed independently.
- Clones are used as execution identities/sessions; they do **not** duplicate proprietary models or bypass provider limits.
- Concurrency and clone count are limited by settings.

## Shared second brain

- Single SQLite-backed memory service used by UI and orchestrator.
- Supports create/list/search/update/delete, tags/categories/project, source attribution, version increment on update, dedupe.
- Search is keyword-based (title/content/tags/project) for zero-dependency local MVP.
- Secret-like content is rejected on write; agent output is redacted/sanitized before storage.

## Safety

- No credentials stored in code/memory.
- Dangerous objective/command patterns flagged (`rm -rf`, destructive git, etc.).
- Approval gate supported (`awaiting_approval`).
- Local workspace root is configured and passed to CLI runs.
- Process timeout + kill escalation.
- Audit log for key actions.
- Output redaction for common token/key patterns.

## Known MVP limitations

- Planner is rule-based (not an LLM planner yet).
- CLI auth/model detection is best-effort from local CLI metadata/help.
- Parallel step execution is in-process; no distributed queue.
- Memory search is lexical, not embedding/vector semantic search.
- "Pause/resume" is represented as status/config control, not deep process checkpointing for all CLIs.
- Provider quotas/rate limits are respected by limiting concurrency but not queried directly.
