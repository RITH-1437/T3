---
name: t3-ci-release-check
description: Pre-release verification: syntax checks, test suites, env config, and startup health
agents: codex, claude, agy
enabled: true
---
- Run syntax checks (node --check), full unit/integration tests, and live health endpoint checks.
- Verify .env.example matches all config variables and no secrets exist in tracked files.
- Emit [TEST: PASS] with exact counts only after every check succeeds.
