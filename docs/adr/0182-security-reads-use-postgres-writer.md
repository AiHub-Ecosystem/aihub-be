# ADR-0182: Keep security decisions on the PostgreSQL writer

- Status: Accepted; implemented for #2020, #2355 and #2356
- Date: 2026-11-23
- Related: [#372](https://github.com/AiHub-Ecosystem/aihub-be/issues/372), [#2020](https://github.com/AiHub-Ecosystem/aihub-be/issues/2020), [#2355](https://github.com/AiHub-Ecosystem/aihub-be/issues/2355), [#2356](https://github.com/AiHub-Ecosystem/aihub-be/issues/2356)

## Context

`CONTROL_PLANE_READ_DATABASE_URL` can point at a read replica. The
`CONTROL_PLANE_READ` client currently supplies API-key status and Organization
Identity Configuration reads used for authorization, as well as audit reads.
API-key authentication also has the existing authenticated cache tiers and
freshness limits accepted by ADR-0114/0174. No replica-lag freshness bound is
defined or observable, so a replica can return revoked authorization data or
stale identity policy on a durable lookup.

## Decision

- Route API-key status and Organization Identity Configuration reads used for
  authorization through the PostgreSQL writer.
- Keep the existing authenticated API-key cache tiers and TTLs. This decision
  selects the writer for durable cache-miss and force-fresh lookups; it does not
  remove the bounded cache policy accepted by ADR-0114/0174.
- Allow audit and other UX reads to use a replica only after its freshness
  bound is measured and observable. Until then, use the writer.
- Do not fall back to a replica for a security decision when the writer is
  unavailable.

## Consequences

Authorization follows current revocation and identity-policy state, at the
cost of additional reads on the writer. #2020 owns the routing change and tests;
it must check pool budgets against #560 before adding another database pool.
This ADR records the target policy, not implementation evidence.

## Authorization source-of-truth inventory

The durable API-key, Organization Identity Configuration and audit reads routed
by #2020 use the Production writer. Sandbox uses its restricted control-plane
login against that same primary, as required by the deployment realm boundary
in [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md) and #351.

The Sandbox trial dispatch recheck (#2356) selects
`CONTROL_PLANE_PRISMA_CLIENT` in Production. In Sandbox it selects
`CONTROL_PLANE_READ_PRISMA_CLIENT`, whose restricted login reaches the
Production primary containing trial credentials. Sandbox's control-plane writer
belongs to its own database and cannot supply those credentials. Both routes
project `pg_is_in_recovery()` alongside the exact Organization, API-key,
End-User and trial-scope lookup. A standby projection refuses dispatch with the
existing generic `UNAUTHORIZED` response. Primary outages retain the existing
identity-store error mapping and never trigger a replica fallback.

This reuses the existing pools and connection settings. The restricted Sandbox
login keeps its existing privileges. The approved UTC month, Sandbox request
environment, expiry, Organization status and required `writing` entitlement
remain authorization predicates immediately before downstream dispatch.

`sandbox-trial-dispatch.module.spec.ts` keeps distinct writer and read clients,
holds the reader on the pre-transition valid snapshot and checks real gateway
dispatch refusal for revocation, expiry, suspension and entitlement removal.
The Sandbox cases mark that snapshot as a standby result. The database lane
also checks the query against PostgreSQL and the four committed transitions.

The Sandbox admission policy (#2355) follows the same tier selection. In
Production the Organization policy and sibling lookup by Creating User
Account use `CONTROL_PLANE_PRISMA_CLIENT` in one statement; in Sandbox they use
`CONTROL_PLANE_READ_PRISMA_CLIENT`, whose restricted login reaches the
Production primary holding Organization rows. The statement projects
`pg_is_in_recovery()`, and a standby result, a missing Organization, or a
reader failure refuses admission through the existing
`sandboxPolicyUnavailable` path with no replica fallback. Reservation pool
snapshots already created keep their pool, including through UTC month
rollover, while new reservations follow the authoritative grant state. The
route reuses the existing pools and connection settings, so it adds no pool
budget impact for #560, no allowance write path for #780, no month-lock change
for #886, and no separate tenant-isolation surface for #928.
