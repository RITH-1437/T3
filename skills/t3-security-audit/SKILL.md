---
name: t3-security-audit
description: Security hardening for XSS, CSRF, injection, path traversal, and secret leaks
agents: claude, codex, agy
enabled: true
---
- Validate and sanitize all user inputs, file paths (realpath checks), and headers (Host/Origin/CSP).
- Never log, commit, or store API keys, tokens, or credentials in code or Shared Brain.
- Escape all untrusted output before rendering and emit [FINDING: security] for any vulnerability.
