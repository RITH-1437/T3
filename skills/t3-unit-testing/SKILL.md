---
name: t3-unit-testing
description: Fast, deterministic unit and integration tests covering edge cases
agents: codex, claude, agy
enabled: true
---
- Use isolated temp directories/DBs and clean up resources in finally blocks.
- Test happy paths, boundary conditions, and failure/error paths.
- Keep tests fast and deterministic; avoid flaky sleeps or external network dependencies.
