# ADR-0238: UTC sessions at the shared PostgreSQL boundary

- Status: Accepted; implemented locally for #2324 on 2026-12-07. Production rollout is separate.
- Date: 2026-12-07
- Related issue: [#2324](https://github.com/AiHub-Ecosystem/aihub-be/issues/2324)
- Amends: [ADR-0088](0088-prisma-for-control-plane-persistence.md), for the shared connection invariant
- Preserves: [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md), including UTC billing months and append-only corrections

## Context

The pinned Prisma PostgreSQL adapter serializes JavaScript `Date` values as UTC
components without an offset. PostgreSQL interprets these parameters using the
session timezone. The issue's isolated reproduction demonstrates changed billing
window membership and expiry comparisons when that session is not UTC; deployed
session settings and customer impact remain unmeasured.

## Decision

**Q1 — Shared connection invariant.** Keep the stock Prisma adapter and require
UTC sessions at the shared PostgreSQL connection boundary, covering runtime,
control-plane write/read, email daily-budget and Operator clients. Establish and
verify the invariant for direct and transaction-pooled connections. PgBouncer
backend changes between transactions must preserve it. Prefer this boundary over
a custom timestamp serializer or fixes repeated in individual repositories.

PgBouncer tracks `TimeZone` per client, but errors in `connect_query` are logged
and ignored. A best-effort initialization query alone is insufficient proof.
See [PgBouncer parameter tracking](https://www.pgbouncer.org/config.html#track_extra_parameters)
and [connect_query](https://www.pgbouncer.org/config.html#connect_query).

**Q2 — Historical evidence.** Do not shift stored timestamps automatically or
recalculate closed billing months as part of this fix. Stored values alone do
not identify which session timezone produced them. Document how to assess the
affected interval and records when provenance establishes a non-UTC serving
session. Confirmed billing corrections follow ADR-0097's append-only adjustment
policy and preserve original evidence.

**Q3 — Configuration precedence.** UTC is a fixed application connection rule,
not a new operator setting. The shared factory's effective startup configuration
must request UTC even when database or role defaults, or a connection URL option,
request another timezone. Preserve unrelated supported connection options and
verify the actual session value. Do not change shared database/role defaults or
add a timezone environment variable. The pinned driver lets parsed URL options
override separately supplied options, so precedence requires a regression.

**Q4 — Connection lifecycle.** Establish and verify UTC for each new or
replacement application connection before it is handed to Prisma. Refuse and
dispose of a connection whose invariant cannot be verified, within finite
connection/verification deadlines and without weakening existing pool limits or
recovery. Do not add a timezone query to each business statement. Business code
must not change the session timezone while using a managed connection.

For transaction pooling, use PgBouncer's per-client `TimeZone` tracking and prove
the invariant across backend reassignment using real PostgreSQL and PgBouncer,
including backends with non-UTC defaults. A successful application-startup probe
alone does not prove later connections or backend switches are safe.

**Q5 — Failure and recovery.** A connection that cannot prove the UTC invariant
must not run business work. Preserve the existing `DATABASE_UNAVAILABLE` contract
at boundaries that translate database failures; affected readiness probes must
not report ready, and an Operator command must fail rather than emit a successful
billing result. Bounded internal diagnostics distinguish a timezone mismatch from
a failed or timed-out verification without logging connection URLs, credentials
or business data. Preserve bounded connection retries, pool recovery and lazy
client construction; do not replay business statements. Work may resume through
a new connection that verifies successfully.

**Q6 — Rollout and rollback.** Keep the change at the shared client boundary and
its verification seams. Add no schema migration, timezone environment variable,
or shared database/role default change. Document draining/restarting the relevant
application processes and using the updated Operator client so every application
connection gains the invariant. Old processes retain the prior limitation during
mixed-version operation, and rollback restores that limitation. PgBouncer rollout
and capacity approval remain with their existing issues. This decision preserves
instants; it does not choose the authoritative source clock owned by #1990/#1991.

**Q7 — Completion evidence.** Integration proof uses the generated Prisma client,
dedicated PostgreSQL 16, and real PgBouncer with the CI-supported configuration.
Unit tests or PGlite are supplementary. Prove:

- Timestamp writes, reads, predicates and expiry comparisons through both model
  operations and parameterized raw SQL preserve the supplied instant.
- The issue's billing fixture returns the correct three November requests and
  record membership, including exact UTC month boundaries and a daylight-saving
  transition.
- UTC, UTC+7 and New York defaults, conflicting URL options, replacement
  connections, backend reassignment and reuse after a client with another
  timezone all preserve the application invariant.
- Failed or timed-out verification runs no business statement, disposes of the
  connection, releases capacity safely, and permits later verified connections
  without weakening existing deadlines or pool limits.

Implementation verification includes the focused integration lanes,
`bun run check:changed` and `bun run verify`. Production settings and historical
customer impact require separately authorized operational evidence.

## Confirmation and implementation status

The owner approved Q1–Q7 and confirmed the shared understanding on 2026-12-07.
The shared pool now requests and verifies UTC before lending each new or
replacement connection. Local generated-client regressions exercise PostgreSQL
16 and the CI-rendered transaction-mode PgBouncer configuration, including
backend reassignment, billing membership, refusal and recovery. This local
implementation evidence does not establish deployed settings or historical
customer impact and does not authorize production operations.
