---
paths:
  - "src/**/*.module.ts"
  - "src/app.module.ts"
  - "src/**/*.port.ts"
---

# Module wiring rules

- Nest modules are composition roots: bind application ports to infrastructure implementations here and nowhere else.
- ADR-0232 changes physical grouping, not Nest boundaries: module-wide composition files may stay at module level, and existing feature-local composition roots stay with their feature. Keep module-wide `public/` and `testing/` support at module level; do not extend Auth's special cross-feature import restrictions to other modules.
- The composition root is a plugin, not a dependency. Nest and `src/cli` are two of them; a test wiring fakes is a third. Use cases and policies must be exercisable without Nest: if removing the DI container would require editing a use case, the wiring has leaked inward.
- `src/cli` is a second composition root for the Operator surface. It owns Postgres client lifetimes and may bind adapters for other modules; Auth adapter construction goes through Auth's public operator facades. A command importing application logic directly is reported by `no-cli-module-internal-import`.
- A module's public seam is the published set in ADR-0106: its module composition root, `application/**.port.ts` contracts, shared Fastify request primitives, symbols published through Nest `exports:`, explicit `public/` facades, and Nest decorators. Before changing or ruling on a cross-module import, confirm the target is reached through one of these seams: an exported guard is used deliberately and is not a coupling bug.
- Port names say which kind of port they are. A durable record port is named after the noun it owns (`OrganizationMembershipPort`, `OrganizationApiKeyPort`); when that noun is derived from a verb, suffix it with `Record` (`OrganizationCreationRecordPort`, `OrganizationRenameRecordPort`) so it cannot be mistaken for the use-case port. A use-case port must carry the verb of the operation it performs, leading the name or following the noun (`CreateOrganizationPort`, `RenameOrganizationPort`, `OrganizationMembershipListPort`, `OrganizationMembershipMutationPort`). Two ports covering the same operation must never differ only in word order.
- A Nest decorator is seam even when no `exports:` array lists it: `GradedRequest` and `RequireOperation` are applied, not resolved, so they compose across modules by import and belong to no DI container.
- Import module public APIs, not another module's infrastructure classes or private files.
- Pure helper functions, constants, or key derivation helpers exported across modules through a `public/` facade must live in `application/` (or `src/common/`), never `infrastructure/`, because `module-code-no-infrastructure-import` forbids `public/` facades from reaching into `infrastructure/`.
- A pure function, constant, type, or interface cannot travel through a Nest `exports:` array, because that publishes providers. Publish it through the owning module's `public/` facade where another module needs it; move the call behind a port only when callers depend on behaviour the composition root binds, not to register the value as a provider to satisfy the architecture rule (ADR-0106).
- The dependency-cruiser rules in [ADR-0106](../../docs/adr/0106-cross-module-imports-are-forbidden-outside-published-seams.md) (amended by ADR-0156 for restricted edges) fail the architecture check for every cross-module or CLI import outside a published seam. They discover the seams from source — module files, application ports, `public/` facades, files declaring a Nest-exported symbol, Nest decorators, and shared Fastify primitives — and match by file path, so an exemption covers the whole declaring file rather than one symbol; publishing a guard makes it reachable, and a plain value becomes reachable through a `public/` facade instead of `exports:`.
- The identity-to-auth edge and the writing/speaking-to-gateway edges are pinned to narrower rules (#1733): each crosses only through the module file, application ports, `public/` facades, Nest exports, and Nest decorators — the shared Fastify request primitive is not seam on these edges — and avatar holds no gateway import at all.
- Keep the dependency direction `presentation -> application -> domain` and `infrastructure -> application`.
- Avoid circular module imports. If two modules need a behavior, define one application port at the owning boundary.
- Do not register speculative Speaking, Reading, billing, or async modules without an externally observable behavior.
