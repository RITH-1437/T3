# 🗺️ T3 Roadmap

## 🧭 Flow

```mermaid
flowchart LR
    P0[✅ P0<br/>MVP Foundation] --> P1[🔜 P1<br/>⚙️ Orchestration]
    P0 --> P2[🔜 P2<br/>🔌 CLI Integration]
    P1 --> P3[⏳ P3<br/>🧠 Shared Brain]
    P2 --> P3
    P3 --> P4[⏳ P4<br/>🛡️ Security]
    P4 --> P5[⏳ P5<br/>🖥️ Product]
    P5 --> P6[⏳ P6<br/>🏢 Scale]

    P0:::done
    P1:::next
    P2:::next
    P3:::later
    P4:::later
    P5:::later
    P6:::later

    classDef done fill:#1f3a2e,stroke:#7cc7a3,color:#dff6ea;
    classDef next fill:#2a2418,stroke:#d7a86e,color:#f6e7c8;
    classDef later fill:#1a1f27,stroke:#667485,color:#d7dde5;
```

## 🗓️ Timeline

```mermaid
timeline
    title T3 Delivery Timeline
    ✅ P0 · MVP
      : 🟢 Node.js + SQLite
      : 🟢 CLI detect (claude / agy / opencode)
      : 🟢 Agent registry + shadow clones
      : 🟢 Shared brain + secret guard
      : 🟢 Planner + execution (single / parallel / review)
      : 🟢 Bus + task/message timeline
      : 🟢 Workspace UX (path + multi-agent composer)
      : 🟢 Tests (store / registry / planner)
    ✅ v0.3 · 🛡️ Hardening
      : 🟢 Host/Origin/JSON request guard + optional auth token
      : 🟢 CSP + scoped file preview
      : 🟢 Per-step write permissions for CLIs
      : 🟢 Retry tasks, skip steps with failed prerequisites
      : 🟢 Clone cleanup, graceful shutdown, log retention
      : 🟢 Floating live-chat launcher
    🔜 P1 · ⚙️ Orchestration
      : 🟡 LLM-backed planning
      : 🟡 Dependency graph (retry/cancel ✅)
      : 🟡 Capability/history selection
    🔜 P2 · 🔌 CLI Integration
      : 🟡 Structured output (--json / stream-json)
      : 🟡 Auth/model/session detect (detection cache ✅)
      : 🟡 Session resume/fork -> T3 runs
      : 🟡 Quota/rate-limit awareness
    ⏳ P3 · 🧠 Shared Brain
      : ⚪ Embedding semantic search
      : ⚪ Memory review queue
      : ⚪ Memory links (tasks/runs/files)
      : ⚪ Memory retention/expiration (run-log retention ✅)
    ⏳ P4 · 🛡️ Security
      : ⚪ Command allowlists/sandbox
      : ⚪ Per-agent workspace ACLs
      : ⚪ OS keychain / encrypted vault
      : ⚪ Budget/concurrency guardrails
    ⏳ P5 · 🖥️ Product
      : ⚪ Desktop (Tauri/Electron)
      : ⚪ Live terminal/diff viewer
      : ⚪ Multi-project + saved workflows
      : ⚪ E2E integration tests
```

## 🔄 Phase Flow

```mermaid
flowchart TD
    S([▶ Start]) --> D0{✅ P0 MVP}
    D0 -->|done| D1{🔜 P1 ⚙️}
    D0 -->|done| D2{🔜 P2 🔌}
    D1 --> D3{⏳ P3 🧠}
    D2 --> D3
    D3 --> D4{⏳ P4 🛡️}
    D4 --> D5{⏳ P5 🖥️}
    D5 --> D6{⏳ P6 🏢}
    D6 --> E([🏁 Ship])

    D0:::done
    D1:::next
    D2:::next
    D3:::later
    D4:::later
    D5:::later
    D6:::later

    classDef done fill:#1f3a2e,stroke:#7cc7a3,color:#dff6ea;
    classDef next fill:#2a2418,stroke:#d7a86e,color:#f6e7c8;
    classDef later fill:#1a1f27,stroke:#667485,color:#d7dde5;
```

## 🔑 Legend

| Sign | Meaning |
|---|---|
| ✅ / 🟢 | Done |
| 🔜 / 🟡 | Next |
| ⏳ / ⚪ | Planned later |
| ⚙️ | Orchestration |
| 🔌 | CLI integration |
| 🧠 | Shared brain |
| 🛡️ | Security |
| 🖥️ | Product/UX |
| 🏢 | Scale |
