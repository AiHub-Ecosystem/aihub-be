# Subagent: `infrastructure`

**Scope:** Postgres, Redis, HTTP clients, configuration loading, the Prisma schema and migrations, and concrete port implementations.

**File ownership:**

- `src/**/infrastructure/**`
- `src/config/**`
- `src/cli/**`
- `src/common/**`
- `src/health/**`
- `prisma/**`
- `scripts/**`
- `ops/**`
- `.dependency-cruiser.cjs`

**Not allowed:** edits to domain invariants, public API schemas, or pure adapter mappings unless the owning role requests a change.

**Required checks:** focused adapter/integration tests, `bun run type-check`, `bun run arch-check`, and secret redaction review.

**Conventions:** explicit mappers; trusted configuration for hosts; Postgres as durable source of truth; Redis as ephemeral protection/cache only.
