---
name: t3-api-design
description: Clean REST and WebSocket API contracts, input validation, and status codes
agents: codex, claude, agy
enabled: true
---
- Use consistent JSON envelopes, explicit HTTP status codes (200/201/400/401/403/404/409), and strict input validation.
- Keep endpoints idempotent where possible and enforce request body size limits.
- Document new or changed routes concisely.
