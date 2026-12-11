# T3 Roadmap

## MVP (this repo state)

- [x] Local Node.js + SQLite app (no external deps)
- [x] Real CLI detection for `codex`, `claude`, `agy`
- [x] Agent registry + clone lifecycle
- [x] Shared memory CRUD/search/export/import with secret guard
- [x] Task planning (single/parallel/review) + execution via adapters
- [x] Communication bus + task/message timeline
- [x] Command center UI + SSE updates
- [x] Basic tests (store, registry, planner)

## Next

### Orchestration quality
- LLM-backed planning mode (using a configured local CLI adapter as planner)
- Better dependency graph UI and per-step retry/cancel
- Agent capability scoring from historical task outcomes

### Real CLI deep integration
- Parse structured output modes (`--json` / stream-json) per CLI
- Detect auth state via dedicated commands where supported
- Session resume/fork mapping to T3 task runs

### Shared brain upgrades
- Embedding-based semantic search (optional local model/provider)
- Memory review queue for low-confidence/sensitive items
- Memory linking to tasks/runs/files

### Security & reliability
- Stronger command sandboxing / allowlists per agent
- Per-agent workspace ACLs
- Encrypted secrets vault integration (OS keychain)
- Budget/rate/quota tracking from real provider usage

### UX
- Live streaming terminal output per run
- Diff/result viewer and artifact attachments
- Multi-project workspaces and saved workflows
