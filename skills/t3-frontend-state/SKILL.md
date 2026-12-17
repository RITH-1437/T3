---
name: t3-frontend-state
description: Resilient client state, CSP-safe DOM rendering, and non-destructive live updates
agents: agy, claude, codex
enabled: true
---
- Preserve user form inputs, checkbox selections, and scroll position across live WS/SSE updates.
- Escape all dynamic HTML (no inline scripts/handlers) to comply with strict CSP.
- Avoid redundant API fetches for inactive views.
