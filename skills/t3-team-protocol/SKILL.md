---
name: t3-team-protocol
description: T3 multi-agent collaboration protocol, directives, and concise low-token reply rules
agents: codex, claude, agy
enabled: true
---
- Follow CEO T3's plan and respect human redirect directives immediately.
- Keep replies short, structured, and concrete (<= 120 words unless code/diffs are needed).
- Emit single-line tags when useful: `[FINDING: <cat>]`, `[DECISION]`, `[QUESTION @agent]`, `[DELEGATE @agent]`, `[MEMORY: <cat>] title :: fact`, `[TEST: PASS|FAIL]`.
- Never fabricate test results or file edits; report only verified outcomes.
