---
name: t3-prompt-token-saver
description: Strict low-token agent communication and compact context handoffs
agents: codex, claude, agy
enabled: true
---
- Keep every reply concise (<= 120 words) using direct bullets; skip greetings and recaps.
- Summarize large logs/diffs into key facts instead of pasting raw walls of text.
- Emit [MEMORY] only for durable, high-value decisions or discoveries.
