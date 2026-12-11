# 🧠 T3 — AI Agent Command Center

**One CEO. Multiple Minds. One Shared Brain.**

T3 is a local-first AI agent command center that unifies **Codex CLI**, **Claude Code CLI**, and **Antigravity CLI** under one orchestration layer. It provides a shared second brain, shadow-clone parallelism, agent-to-agent communication, and a CEO orchestrator named **T3**.

> ℹ️ **Status:** MVP (functional local foundation). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/ROADMAP.md`](docs/ROADMAP.md).

## ✨ What this MVP delivers

- 🛰️ **Agent registry** — Codex, Claude Code, and Antigravity with real local CLI detection.
- 🔌 **CLI adapter layer** — real process execution (`codex`, `claude`, `agy`), no fake "connected" state.
- 👥 **Shadow clones** — independent clone sessions per parent agent; assign tasks, monitor, stop independently.
- 🧠 **Shared second brain** — persistent SQLite memory with categories, tags, source attribution, keyword search, dedupe, edit/delete, export/import.
- 💬 **Communication bus** — structured agent/CEO messages with task context and audit trail.
- 🎯 **Task orchestration** — T3 CEO plans, assigns, runs sequential/parallel/review steps, consolidates results.
- 🖥️ **Web command center UI** — workspace, dashboard, agent fleet, clone manager, shared brain, comms, tasks, settings.
- 🛡️ **Safety** — no secrets in source, dangerous-command approval gate, workspace restriction, audit log, clone isolation, timeouts/limits.

## 🚀 Quick start

### ✅ Prerequisites
- 🟢 Node.js >= 22.5 (uses built-in `node:sqlite`)
- 🔌 Optional local CLIs: `codex`, `claude`, `agy` (T3 detects what is installed)

### ▶️ Run

```bash
npm install   # no dependencies required; keeps package-lock workflow consistent
npm run dev   # starts server with watch mode
# or
npm start
```

🌐 Open http://localhost:7433

### 🧪 Tests

```bash
npm test
```

## ⚙️ Configuration

Copy `.env.example` to `.env` (optional). All settings can also be edited in the Settings UI.

| Setting | Meaning | Default |
|---|---|---|
| `T3_PORT` | 🌐 Server port | `7433` |
| `T3_DB_PATH` | 🗄️ SQLite database path | `./data/t3.db` |
| `T3_WORKSPACE_ROOT` | 📁 Default workspace root for agent tasks | current dir |
| `T3_REQUIRE_COMMAND_APPROVAL` | 🛡️ Approval for dangerous commands | `true` |
| `T3_MAX_CLONES_PER_AGENT` | 👥 Clone limit per agent | `5` |
| `T3_MAX_PARALLEL_TASKS` | ⚡ Concurrency limit | `3` |

## 🔄 How it works

1. 📝 **User** submits an objective in the Workspace (with project path + selected agents).
2. 🎯 **T3 CEO** creates a plan (rule-based MVP planner) and selects agents by capability.
3. 👥 T3 can spawn **shadow clones** (independent execution sessions using the same CLI adapter/config as the parent).
4. 🔌 Agents/clones run through real CLI adapters; outputs are captured and posted to the communication bus.
5. 🧠 Important findings are written to the **shared second brain** (SQLite) with source attribution.
6. ✅ T3 consolidates results and reports status in the UI.

## 🔌 CLI integration reality (MVP)

| Agent | Local CLI | MVP integration | Status rule |
|---|---|---|---|
| Codex | `codex` | Detected via `codex --help`. Task execution uses `codex exec` (non-interactive). | ✅ Real detection only |
| Claude Code | `claude` | Detected via `claude --help`. Task execution uses `claude -p --output-format text`. | ✅ Real detection only |
| Antigravity | `agy` | Detected via `agy --help`. Task execution uses `agy --print --output-format text`. | ✅ Real detection only |

> ⚠️ T3 **never reports a CLI as connected unless the binary is detected**. If a CLI is missing or unauthenticated, the UI shows the real state and the adapter returns a structured error.

## 🛡️ Security notes

- 🔒 API keys are never stored in source or memory. Use local environment variables / CLI auth.
- 🚧 Dangerous command patterns require approval when `T3_REQUIRE_COMMAND_APPROVAL=true`.
- 📁 Agent file access is constrained to the configured workspace root.
- 📜 Audit log records orchestration, clone, memory, and command-approval actions.
- 🧼 Memory write API rejects obvious secret-like values.

## 📁 Project layout

```text
src/
  server/        # 🌐 HTTP + SSE server, API routes
  core/          # 🎯 orchestrator, registry, clones, tasks, bus, policy
  adapters/      # 🔌 CLI adapters (codex/claude/agy) + base
  db/            # 🗄️ SQLite schema and data access
public/          # 🖥️ Command Center UI
tests/           # 🧪 node:test tests
docs/            # 📚 architecture, roadmap, troubleshooting
```

## 📚 Docs

- 🏗️ [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — architecture and data flow
- 🗺️ [`docs/ROADMAP.md`](docs/ROADMAP.md) — flow + timeline roadmap
- 🩺 [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — common issues

## 📄 License

MIT
