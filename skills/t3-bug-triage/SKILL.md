---
name: t3-bug-triage
description: Root-cause debugging, minimal reproduction, and targeted regression fixes
agents: codex, claude, agy
enabled: true
---
- Reproduce the bug first and identify the exact root cause (file + line) before editing.
- Apply the smallest fix that resolves the root cause without masking symptoms.
- Add or update a regression test and emit [FINDING: bug] + [TEST: PASS|FAIL].
