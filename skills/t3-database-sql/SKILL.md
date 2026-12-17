---
name: t3-database-sql
description: Safe SQLite/Postgres queries, schema migrations, indexes, and transactions
agents: codex, claude, agy
enabled: true
---
- Always use parameterized queries; never concatenate user input into SQL.
- Add indexes for frequent lookup/sort columns and wrap multi-step writes in transactions.
- Close DB handles cleanly on shutdown and keep migrations backward-compatible.
