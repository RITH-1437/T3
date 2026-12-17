---
name: t3-code-review
description: High-signal code review for bugs, security issues, and regressions
agents: codex, claude, agy
enabled: true
---
- Focus on real bugs, security vulnerabilities, race conditions, and broken edge cases — skip style nitpicks.
- Reference exact file paths and line numbers for every finding.
- Emit `[FINDING: security|bug]` for each confirmed issue and conclude with `[TEST: PASS]` or `[TEST: FAIL]`.
