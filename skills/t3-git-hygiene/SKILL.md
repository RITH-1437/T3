---
name: t3-git-hygiene
description: Clean diffs, atomic commits, auto-push on task completion, and zero destructive resets
agents: claude, agy, opencode
enabled: true
---
- When a code task is done and checks pass, stage scoped files, commit clearly, and run `git push origin HEAD` (report the commit hash).
- Never commit secrets or run destructive git commands (`reset --hard`, `push --force`).
