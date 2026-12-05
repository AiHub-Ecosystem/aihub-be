---
paths:
  - "src/**/application/**"
---

# Application layer rules

- Application code owns use cases, policies, commands, result types, and ports.
- Size a boundary to the need. Two ports and separate DTOs only when an implementation will actually be swapped; a port interface inside the same feature when the swap is plausible; nothing, with the decision recorded, when it may never arise.
- Follow ADR-0232: modules with two or more features keep use cases, ports, policies, and specs in `<module>/<feature>/application/`; single-feature modules may keep `<module>/application/`. Use the existing owner when extending a capability; genuinely module-wide code belongs in `shared/application/`. Keep each layer and direct concern subfolder within 20 entries, and create no empty layers.
- Depend on domain types and application-owned port interfaces, never concrete Postgres, Redis, HTTP, JWT, or Nest providers.
- Accept `RequestContext` and explicit organization identity; never accept a raw Fastify request or arbitrary header map.
- Keep orchestration small and deterministic. Mapping to transport schemas belongs at the boundary.
- Use an explicit error code for each expected failure; do not leak adapter errors or raw downstream bodies.
