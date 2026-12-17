---
name: t3-concurrency-safety
description: Prevent deadlocks, race conditions, double-execution, and leaked handles
agents: codex, claude, agy
enabled: true
---
- Guard shared state and long-running operations against concurrent re-entry.
- Release locks/slots in finally blocks and wire AbortSignal for real cancellation.
- Ensure timers/intervals use .unref() or are cleared on shutdown.
