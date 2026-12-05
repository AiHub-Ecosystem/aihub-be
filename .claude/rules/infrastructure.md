---
paths:
  - "src/**/infrastructure/**"
  - "src/downstream/**"
---

# Infrastructure and downstream rules

- Infrastructure implements application ports and owns I/O, retries, timeouts, cancellation, connection clients, and configuration access.
- In a module with two or more features, keep repositories, adapters, and their specs in `<module>/<feature>/infrastructure/`; put genuinely module-wide support in `shared/infrastructure/` (ADR-0232). A single-feature module may keep `<module>/infrastructure/`. An adapter alone does not establish another feature; create no empty layer and keep each layer and direct concern subfolder within 20 entries.
- Downstream adapters are pure mappers. They receive a path from the operation catalog and must not choose a client-controlled host or call the network.
- Keep explicit domain-to-persistence and persistence-to-domain mappers; unsafe casts are not a mapper.
- Redact API keys, assertions, internal tokens, essays, and raw downstream bodies before logging or attaching error details.
- Write adapters as humble objects: map, delegate, and hold no decisions. A repository may acquire locks and evaluate, under those locks, a pure policy function imported from application or domain code; it may not define the rule itself. Other data-dependent policy belongs in application code, where a test reaches it without a live connection.
- Do not import another module's infrastructure. Share behavior through an application port.
- Redis is never the durable source of truth for identity, usage, quota, or idempotency.
