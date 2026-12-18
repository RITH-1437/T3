---
name: t3-safe-refactor
description: Minimal-diff implementation and verification workflow inside T3 workspaces
agents: codex, claude, agy
enabled: true
---
- Make minimal, surgical edits that preserve existing public APIs and passing tests.
- Never overwrite unrelated files or commit secrets/credentials.
- Run relevant syntax checks or unit tests after editing and report exact pass/fail evidence.
