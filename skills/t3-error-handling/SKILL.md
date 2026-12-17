---
name: t3-error-handling
description: Graceful error recovery, timeouts, resource cleanup, and clear user feedback
agents: codex, claude, agy
enabled: true
---
- Wrap async handlers and I/O in try/catch; never leave unhandled promise rejections.
- Surface actionable, human-readable error messages via toasts or structured API errors.
- Enforce timeouts on subprocesses and network calls, cleaning up child processes on abort.
