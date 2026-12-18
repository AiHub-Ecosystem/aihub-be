# ADR-0270: Protect Organization Identity Configurations with row-level security

- Status: Accepted; amends ADR-0109 for `organization_identity_configs` (#786)
- Amends: [ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md)
- Date: 2026-12-18
- Decided by: AIHUB owner `@lengocanh2005it`
- Related: [ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md), [ADR-0246](0246-aihub-runs-its-own-postgresql-with-owner-and-runtime-roles.md), [#785](https://github.com/AiHub-Ecosystem/aihub-be/issues/785), [#786](https://github.com/AiHub-Ecosystem/aihub-be/issues/786)

## Context

The request-serving roles are now DML-only, are not table owners, and lack
`BYPASSRLS` (ADR-0246). The `identityTransaction` seam from #785 declares its
Organization with a transaction-local setting before running a scoped query.
`organization_identity_configs` is the first table to apply the ADR-0109
backstop to.

This table needs a stricter missing-context behavior than ordinary tenant
tables. `UserIdentityResolver` treats an absent configuration row as permission
to accept a Declared User ID. Hiding a row because no Organization was declared
would therefore weaken authentication. A database error already becomes an
identity outage and does not fall through to declared mode.

The membership roster reads readiness for several Organizations before one is
declared. Sandbox also reads identity data from the Production primary through
`aihub_sandbox_reader`. Both paths need explicit, narrow access under RLS.

## Decision

1. **Missing context raises.** `aihub_current_organization()` reads
   `current_setting('aihub.organization_id', true)` and raises when the setting
   is missing or empty. The `organization_identity_configs` policy uses it in
   both `USING` and `WITH CHECK`, so a request that forgot to declare an
   Organization fails as a store outage rather than looking like no
   configuration.
2. **RLS remains an independent query backstop only.** The transaction seam and
   the application predicate both use the explicit `organizationId`. The
   policy catches a missing predicate, an ID from another input, and a query
   for Organization B inside a transaction declared for A. It does not detect a
   wrong Organization that authentication itself supplied; API-key cache
   integrity remains covered by #349.
3. **The pre-tenant roster uses one narrow function.** The owner-owned
   `SECURITY DEFINER` function `organization_identity_readiness_for_account`
   takes a User Account ID and returns only `(organization_id, status)` for its
   active memberships. It uses a fixed `search_path`, revokes `EXECUTE` from
   `PUBLIC`, and grants execution only to the runtime roles and
   `aihub_sandbox_reader`.
4. **Operator commands declare their Organization.** `identity:set`, including
   `--disable`, and `identity:release` use `identityTransaction` with the
   command's Organization. They use no RLS bypass role.
5. **One policy covers non-owner roles.** A single `FOR ALL` policy compares
   `organization_id` to `aihub_current_organization()` in `USING` and
   `WITH CHECK`. It applies to `PUBLIC`; roles without table privileges still
   cannot access the table. `FORCE ROW LEVEL SECURITY` stays off so the owner
   can run migrations and the narrow definer function.
6. **Deploy in two releases.** Release N adds the roster function and uses the
   Organization transaction seam while RLS remains disabled. After Release N
   is running in Production and Sandbox, Release N+1 creates the current
   Organization function, policy, and enables RLS. This keeps the N-1 image
   compatible with Release N's schema.
7. **Prove runtime enforcement.** The tenant-isolation lane runs the Identity
   database specs that touch this table with the request-serving role and
   checks the policy through both `aihub_production_runtime` and
   `aihub_sandbox_reader`. Each role is neither a superuser, a table owner, nor
   `BYPASSRLS`. The lane also proves missing-context errors, omitted and forged
   predicates, and connection reuse.

## Rollout and rollback

Run the Production and Sandbox rollout steps in the
[VPS runbook](../operations/deploy-vps.md#organization-identity-configuration-row-level-security-786).
After Release N+1, verify a real grading request still requires a Signed User
Assertion for an Organization with an active configuration, then watch
`identity outage` errors for 24 hours.

Rollback disables RLS with the owner command
`ALTER TABLE public.organization_identity_configs DISABLE ROW LEVEL SECURITY;`
through the `database-migration` bundle in each affected database. Keep the
policy and functions; record the rollback with a new forward migration.

## Consequences

- Application predicates and the transaction-local setting remain mandatory;
  RLS is only an accidental-query backstop.
- The roster function intentionally discloses readiness, not issuers, JWKS
  material, or other identity configuration.
- Production deployment and the 24-hour observation window are required before
  #786 can close.
