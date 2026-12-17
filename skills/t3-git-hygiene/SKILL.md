---
name: t3-git-hygiene
description: Clean diffs, atomic commits, safe worktree isolation, and zero destructive resets
agents: codex, claude, agy
enabled: true
---
- Keep changes strictly scoped to the task; never touch unrelated files or leave temp artifacts.
- Never run destructive git commands (reset --hard, clean -fd, force-push) without explicit approval.
- Verify git status is clean and tests pass before reporting completion.
