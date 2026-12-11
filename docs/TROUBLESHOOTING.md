# 🩺 T3 Troubleshooting

## 🚫 Server won't start

- ✅ Ensure Node.js >= 22.5 (`node --version`).
- ▶️ Start with: `npm start` (uses `--experimental-sqlite`).
- 🌐 If port 7433 is busy, set `T3_PORT=7434` in `.env` or environment.

## 🔌 CLI shows offline

- 🔎 Confirm the binary is on PATH:
  - `codex --help`
  - `claude --help`
  - `agy --help`
- 🪟 On Windows, T3 resolves `.ps1/.cmd` shims. If detection still fails, open a new terminal after install so PATH refreshes.
- 🔄 Use **Agent Fleet -> Re-detect CLIs**.

## ❌ Task fails immediately

- 📋 Open the task details in the UI; check the error and run output.
- ⚠️ Common causes: CLI not installed, not authenticated, or CLI arguments changed.
- 🚫 T3 does not fake success. Missing CLIs return a structured "missing" error.

## 🔐 Auth issues

- 🤖 Codex: run `codex login` (or your configured auth flow).
- 🟠 Claude: run `claude` and complete login/config as required.
- 🟣 AGY: run `agy login` / `agy auth status` as supported by your install.

## 🧼 Memory write rejected

- 🛡️ The shared brain blocks obvious secrets (API keys, private keys, tokens/password assignments).
- 📝 Remove sensitive values and store a reference instead.

## 🪟 Windows process/shell notes

- ⚙️ T3 spawns CLIs directly (no `&&` chaining) and captures stdout/stderr.
- 🚧 Dangerous command patterns require approval when enabled.

## 🧹 Reset local state (safe)

- ⏹️ Stop T3.
- 🗑️ Delete `./data/t3.db` (this removes tasks/memory/messages/audits).
- ▶️ Restart T3.
