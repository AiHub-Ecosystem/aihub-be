# ADR-0246: AIHUB runs its own PostgreSQL with owner and runtime roles

- Status: Accepted; implementation pending (#298).
- Date: 2026-12-09
- Approval: User accepted the recommended answers to Q1–Q16 in the issue #298 design discussion and confirmed the shared understanding on 2026-12-09.
- Related issue: [#298](https://github.com/AiHub-Ecosystem/aihub-be/issues/298)
- Amends: [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md) (its residual risk that Production still logs in as the shared `aihub_admin` superuser).
- Related: [#393](https://github.com/AiHub-Ecosystem/aihub-be/issues/393), [#1084](https://github.com/AiHub-Ecosystem/aihub-be/issues/1084), [#1375](https://github.com/AiHub-Ecosystem/aihub-be/issues/1375), [#300](https://github.com/AiHub-Ecosystem/aihub-be/issues/300).

## Context

AIHUB keeps its Production database `aihub` and Sandbox database
`aihub_sandbox` on a PostgreSQL cluster (`aihub-db`) owned by another team.
Production logs in as `aihub_admin`, a superuser shared with other
applications. ADR-0244 separated the Deployment secret realms but left that
residual risk: a compromised Production credential can still reach Sandbox
state, and neither tier's runtime can be distinguished from a migration.
The append-only tables are protected only by application discipline (#393).

## Decision

1. **AIHUB runs its own PostgreSQL (Q1).** A new Compose service
   `aihub-postgres` in `docker-compose.production.yml`. Both `aihub` and
   `aihub_sandbox` move there; the move itself is an operator cutover step,
   and until it runs the app services keep their existing networks and
   `depends_on` (Q3).
2. **Owner and runtime roles per tier (Q2).** Each Runtime tier has an owner
   role that owns the schema and runs migrations
   (`aihub_production_owner`, `aihub_sandbox_owner`) and a runtime role with
   DML only — no DDL, no TRUNCATE (`aihub_production_runtime`,
   `aihub_sandbox_runtime`).
3. **Databases keep their names (Q3).** `aihub` is owned by
   `aihub_production_owner` and `aihub_sandbox` by `aihub_sandbox_owner`.
   No database is renamed or merged at cutover.
4. **Static passwords through Vault (Q4).** Role passwords stay static and
   are delivered by Vault Agent as today; no dynamic database secrets.
5. **Backups keep dumping from inside the container (Q5).**
   `backup-postgres.sh` takes the container name from
   `AIHUB_POSTGRES_CONTAINER`, defaulting to `aihub-db` until the operator
   flips it at cutover.
6. **Pinned image and settings (Q6).** Image `postgres:16.15-alpine`;
   data checksums at initdb (`--data-checksums`); `wal_level=logical`,
   `max_replication_slots=10`, `max_wal_senders=10`,
   `max_slot_wal_keep_size=1GB`, `max_connections=100`,
   `shared_buffers=128MB`; `mem_limit: 768m`; its own named volume
   `aihub-postgres-data`. Minor releases are applied within 30 days;
   PostgreSQL 16 end of life is 2028-11-09.
7. **The superuser is operator-only (Q7).** The `postgres` superuser is for
   the operator and backups via `docker exec`; no application bundle holds
   it. Its password comes from a host secret file
   (`POSTGRES_PASSWORD_FILE`).
8. **Loopback only (Q8).** The instance publishes only
   `127.0.0.1:5434:5432`, for postgres-exporter and the operator tunnel.
9. **Append-only tables (Q9).** The runtime role has only `INSERT` and
   `SELECT` on `organization_audit_events` and `usage_records` — no UPDATE,
   DELETE or TRUNCATE. This is the privilege half of #393.
10. **Grants are provisioned once (Q10).** Runtime grants are set in
    `ops/postgres/provision-roles.sql` using
    `ALTER DEFAULT PRIVILEGES FOR ROLE <owner>`; Prisma migrations never
    name a role.
11. **Two `SECURITY DEFINER` functions (Q11).** Audit redaction (#103) and
    usage-retention pruning run through functions owned by the owner role:
    `redact_account_audit_events` and `prune_expired_usage_records`.
12. **Cutover is an operator procedure (Q12).** Stop writers, dump/restore
    without the sample and backup tables, provision roles, recreate the
    email publication and slots, switch Vault, restart, and keep `aihub-db`
    untouched for 7 days. The runbook is
    [deploy-vps.md](../operations/deploy-vps.md).
13. **The prune function owns its cutoff (Q13).** `prune_expired_usage_records`
    computes its own 13-calendar-month cutoff and takes no cutoff argument,
    so a caller cannot widen retention by passing one.
14. **Narrow logins keep their roles (Q14).** `aihub_sandbox_reader`
    (Sandbox reads Production control-plane columns), `aihub_email_budget`,
    `aihub_email_wal_production`, `aihub_email_wal_sandbox` and
    `aihub_monitoring` keep their existing least-privilege roles on the new
    instance. The monitoring snapshot/statement functions are installed by
    and owned by the installing role (`CURRENT_USER`), never a named admin.
15. **A separate migration bundle (Q15).** The owner credential lives at
    Vault path `secret/aihub/<tier>/database-migration`, rendered by that
    tier's Vault Agent into its own host directory
    (`AIHUB_MIGRATION_SECRETS_HOST_DIR` /
    `AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR`). Only `migrate` and
    `migrate-sandbox` mount it, and they stop mounting the runtime secrets
    directory. The runtime bundles hold only the runtime-role URLs.
16. **This record (Q16).** ADR-0246 records Q1–Q16 and amends ADR-0244.

## Consequences

- A compromised runtime credential can no longer run DDL, truncate, or
  rewrite audit and usage history, and Production can no longer reach
  Sandbox state as a shared superuser.
- AIHUB now operates its own PostgreSQL: upgrades, patching within 30 days
  of a minor release, backups and the 2028-11-09 end of life are its own.
  The connection budget is re-measured against this instance before the
  PgBouncer rollout gate is met.
- Migrations run as the owner role, so both tiers need the separate
  migration bundle provisioned in Vault before the code that reads it
  deploys; the migration entrypoint fails closed when it is missing.
- Objects created by migrations inherit runtime grants only through the
  default privileges set by the provisioning script; re-running that script
  is part of adding a table after cutover.
- Until the operator cutover, `aihub-db` remains the live instance and the
  new service is inert: nothing depends on it.
