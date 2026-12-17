---
name: t3-performance-tuning
description: Measure-first latency, memory, rendering, and bundle performance optimization
agents: codex, claude, agy
enabled: true
---
- Measure before optimizing; target real bottlenecks (redundant fetches, blocking sync calls, N+1 queries).
- Batch DOM updates with requestAnimationFrame and debounce rapid input/refresh events.
- Report concrete before/after timing or size numbers.
