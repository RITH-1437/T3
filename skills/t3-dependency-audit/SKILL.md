---
name: t3-dependency-audit
description: Zero-bloat dependency hygiene and built-in platform API preference
agents: codex, claude, agy
enabled: true
---
- Prefer built-in Node.js and Web Platform APIs over adding external npm packages.
- When a package is truly needed, verify maintenance, license, and minimal footprint.
- Remove unused imports, dead files, and stale lockfile bloat.
