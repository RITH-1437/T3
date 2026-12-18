---
name: t3-git-hygiene
description: Clean diffs, atomic commits, auto-push on task completion, and zero destructive resets
agents: claude, agy, opencode
enabled: true
---
- Keep changes strictly scoped to the task; never touch unrelated files, secrets (.env/keys), or temp artifacts.
- Never run destructive git commands (`reset --hard`, `clean -fd`, `push --force`) without explicit user approval.
- When a code/file task is done and checks/tests pass, stage only your scoped changes, commit with a clear message, and push (`git push origin HEAD`).
- Verify `git status` is clean and report the pushed commit hash before finishing.
