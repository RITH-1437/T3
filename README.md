# 🧠 T3 — AI Agent Command Center

**One CEO. Multiple Minds. One Shared Brain.**

T3 is a local-first AI agent command center that unifies **Claude Code CLI**, **Antigravity CLI** and **OpenCode CLI** under one orchestration layer. It provides a shared second brain, shadow-clone parallelism, agent-to-agent communication, and a CEO orchestrator named **T3**.

> ℹ️ **Status:** v0.3.0 — hardened local foundation. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/ROADMAP.md`](docs/ROADMAP.md).

## ✨ What this MVP delivers

- 🛰️ **Agent registry** — Claude Code, Antigravity, and OpenCode with real local CLI detection.
- 🔌 **CLI adapter layer** — real process execution (`claude`, `agy`, `opencode`), no fake "connected" state.
- 👥 **Shadow clones** — independent clone sessions per parent agent; assign tasks, monitor, stop independently.
- 🧠 **Shared second brain** — persistent SQLite memory with categories, tags, source attribution, keyword search, dedupe, edit/delete, export/import.
- 💬 **Communication bus** — structured agent/CEO messages with task context and audit trail.
- 🎯 **Task orchestration** — T3 CEO plans, assigns, runs sequential/parallel/review steps, consolidates results.
- 🖥️ **Web command center UI** — dashboard, mission composer, agent fleet, clone manager, shared brain, comms, tasks, settings.
- 🐞 **Debug Console** — in Settings: set the log level, watch redacted T3 events/API calls/errors live, filter and clear the in-memory buffer.
- 🤖 **Floating live chat** — click the bot button (bottom-right) to open the multi-agent chat workspace from any page; it shows an unread badge and pulses while agents are working. `Esc` closes it, ⤢ expands it.
- 🛡️ **Safety** — no secrets in source, dangerous-command approval gate, workspace restriction, audit log, clone isolation, timeouts/limits.

## ⌨️ Slash commands

Type `/` in the Live Workspace composer (or click **/ Commands**) to open the command palette. It matches command names first, then descriptions; use ↑/↓ and Enter or Tab to pick, and it shows the expected arguments while you type them. The **×** button clears the composer.

| Command | What it does |
|---|---|
| `/inspect` | Inspect the open session (plan steps, runs, messages, context, file changes), or the fleet when no session is open |
| `/inspect @agent` | Agent detail: CLI path/version, auth, model, skills, clones, active runs. For a shadow clone it shows what it inherits from its parent and any drift |
| `/inspect fleet` | All agents, clones and active runs |
| `/clear`, `/compact` | Archive the session context to the Archive Port and clear the live chat (outside a session, `/clear` just clears the composer and last result) |
| `/help` | Every command: `/status`, `/agents`, `/pause`, `/resume`, `/stop`, `/approve`, `/redirect`, `/clone`, `/remember`, `/test`, `/model`, `/skills`, `/skill` |

Commands run outside a session show their result in a card above the composer; inside a session the reply is posted to the chat.

Shadow clones are told they are clones of their parent (work only your step, don't redo siblings' work, don't hand the step back to the parent). `/model <agent> <model>` also updates clones that still follow the parent's model.

## 🚀 Quick start

### ✅ Prerequisites
- 🟢 Node.js >= 22.5 (uses built-in `node:sqlite`)
- 🔌 Optional local CLIs: `claude`, `agy`, `opencode` (T3 detects what is installed)

### ▶️ Run

```bash
npm install   # no dependencies required; keeps package-lock workflow consistent
npm run dev   # starts server with watch mode
# or
npm start
```

🌐 Open http://localhost:7433

> ⚠️ `npm run dev` uses `node --watch`, so **every file edit restarts the server and stops any agent that is working**. While you are giving agents real tasks (especially if another tool is editing this repo), use `npm start`. After a restart, interrupted runs are marked failed, their plan steps are closed out, and the chat shows which agent was stopped so you can resend.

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
| `T3_MAX_PARALLEL_TASKS` | ⚡ Concurrency limit (1–16) | `3` |
| `T3_TASK_TIMEOUT_MS` | ⏱️ Per-run timeout | `300000` |
| `T3_LOG_LEVEL` | 🐞 Debug Console minimum level (`debug\|info\|warn\|error`); editable in Settings | `info` |
| `T3_AGENT_WRITE_ACCESS` | ✍️ Let implementation steps edit files | `true` |
| `T3_AGENT_FULL_ACCESS` | 🔓 Every step runs any command with no permission prompts or sandbox (Claude `bypassPermissions`, Antigravity `accept-edits`, OpenCode `--auto`) | `false` |
| `T3_HOST` | 🌐 Bind address | `127.0.0.1` |
| `T3_AUTH_TOKEN` | 🔑 Required when `T3_HOST` is not loopback | empty |
| `T3_ALLOWED_HOSTS` | 🧭 Extra hostnames accepted in the `Host` header | empty |
| `T3_LOG_RETENTION_DAYS` | 🧹 Delete terminal logs older than this at startup | `14` |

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
| Claude Code | `claude` | `claude -p --output-format stream-json --verbose --include-partial-messages [--permission-mode acceptEdits\|bypassPermissions]` (prompt on stdin; the reply and `▸ Tool: …` lines stream live into the chat's thinking bubble) | ✅ Real detection only |
| OpenCode | `opencode` | `opencode run --archived [--auto]` (prompt on stdin; `--auto` for write/full steps) | ✅ Real detection only |
| Antigravity | `agy` | `agy [--mode accept-edits] --output-format stream-json --disable-slash-commands --print=<prompt>` (reply streams live; read-only steps are enforced by the `t3-readonly` hook) | ✅ Real detection + live ping |

Write permission is only granted to implementation/delegation steps, and only while `T3_AGENT_WRITE_ACCESS` is on. Audit, review and Q&A steps run read-only. Detection results are cached for 60 s; **Re-detect** refreshes them.

> ⚠️ T3 **never reports a CLI as connected unless the binary is detected**. If a CLI is missing or unauthenticated, the UI shows the real state and the adapter returns a structured error.

## 🛡️ Security notes

- 🌐 The server binds to `127.0.0.1` and refuses to start on any other address unless `T3_AUTH_TOKEN` is set (sign in once at `http://host:port/?token=…`).
- 🚫 Requests from other websites are refused: the `Host` header must be this server (blocks DNS rebinding), the browser `Origin` must match (blocks cross-site requests and WebSocket hijacking), and API bodies must be JSON.
- 🧱 A strict Content-Security-Policy stops any script but T3's own from running, so agent output can't execute in the UI. HTML previews render markup and CSS only.
- 📄 File previews are limited to the configured workspace or a workspace a session actually used, after symlinks are resolved.
- 🔒 API keys are never stored in source or memory. Use local environment variables / CLI auth.
- 🚧 Dangerous command patterns require approval when `T3_REQUIRE_COMMAND_APPROVAL=true`.
- 📁 Agent file access is constrained to the configured workspace root.
- 🔏 agy read-only steps: agy's `--mode plan` does not block edits in print mode, so T3 adds a `t3-readonly` hook to agy's global `~/.gemini/config/hooks.json` (other hooks are kept). It blocks file edits and shell commands only while T3 runs a read-only agy step (`T3_AGY_READONLY=1`); other agy use is unaffected. If agy keeps retrying blocked tools, T3 stops it after 4 attempts. Remove the `t3-readonly` entry to uninstall.
- 📜 Audit log records orchestration, clone, memory, and command-approval actions.
- 🧼 Memory write API rejects obvious secret-like values.

## ⏹️ Stopping

`Ctrl+C` stops running agent processes, closes live streams and exits. Press it twice to force-exit.

## 📁 Project layout

```text
src/
  server/        # 🌐 HTTP + SSE server, API routes
  core/          # 🎯 orchestrator, registry, clones, tasks, bus, policy
  adapters/      # 🔌 CLI adapters (claude/agy/opencode) + base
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
