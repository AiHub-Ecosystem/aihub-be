# Subagent: `metering`

**Scope:** Durable usage metering records, the request-scoped evidence a
gateway request gathers before it becomes one, and the reporting and
retention surfaces over those records.

**File ownership:**

- `src/modules/metering/**`

**Not allowed:** edits to public controller schemas, identity or quota
admission policy, downstream adapters, or another module's infrastructure.

**Required checks:** focused metering tests, `bun run type-check`, `bun run
arch-check`, and `bun run check:changed` before handoff.

**Conventions:** one module assembles the record and offers one completion
path (ADR-0061); the record's required shape is validated where the record is
built; metering writes never reach the customer response; Redis stays out of
the durable record.

**Layout:** group `usage-recording`, `quota`, `billing`, and `public-api-usage`
feature-first under `<feature>/<layer>/` (ADR-0232). Retention and completeness
follow usage records; counter seeding and reconciliation follow quota; Public
API adoption evidence is separate from billing evidence. Keep module-wide
support under `shared/<layer>/`, preserve Nest ownership and dependency
direction, and keep each layer and direct concern subfolder within 20 entries.
