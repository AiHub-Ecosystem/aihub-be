# ADR-0246: AIHUB runs its own PostgreSQL with owner and runtime roles

- Status: Accepted; implemented, and #298 closed 2026-12-09 after the Production and Sandbox databases moved to `aihub-postgres`.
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
   `aihub-postgres` in AIHUB's Compose project — `docker-compose.production.yml`
   in this repository. Both `aihub` and `aihub_sandbox` move there in one
   maintenance window. This is the only way no other application can read
   or write AIHUB data; AIHUB also owns checksums, patching and
   configuration.
2. **Owner and runtime roles per tier (Q2).** Per tier an owner role owns
   the objects and runs migrations — its credential lives only in the
   migration bundle mounted only by `migrate` — and a runtime role with DML
   only, no DDL and no TRUNCATE. The narrow logins (`aihub_sandbox_reader`,
   the email budget login, the two email WAL logins and
   `aihub_monitoring`) keep their purpose and are recreated on the new
   instance.
3. **Tables this repository did not create do not move (Q3).**
   `academic_samples`, `wispace_samples`, `wispace_essay_references` and
   `quota_backup_20261003` are left behind; one separate dump of them,
   encrypted with `age` to the backup key, is kept. The repo-created
   `writing_practice_dev_*` tables move.
4. **Static passwords via Vault Agent (Q4).** Dynamic credentials stay with
   #1084: revocation with pooled open sessions is unproven.
5. **Scope (Q5).** CD deploy-user sudo/docker rights are tracked in #300,
   not here. The old `aihub-db` container environment stops mattering to
   AIHUB once it moves.
6. **Pinned image and settings (Q6).** Image `postgres:16.15-alpine`;
   data checksums at initdb (`--data-checksums`); `wal_level=logical`,
   `max_replication_slots=10`, `max_wal_senders=10`,
   `max_slot_wal_keep_size=1GB`, `max_connections=100`,
   `shared_buffers=128MB`; `mem_limit: 768m`; its own named volume
   `aihub-postgres-data`. Minor releases are applied within 30 days;
   PostgreSQL 16 end of life is 2028-11-09. Major upgrades stay with #1375.
7. **The superuser is operator-only (Q7).** The `postgres` superuser is for
   the operator and backups via `docker exec` only. Its password is in a
   host secret file, in no Vault realm, held by no application.
8. **Loopback only (Q8).** The instance publishes only `127.0.0.1:5434`
   (to container port 5432), for postgres-exporter and the operator tunnel.
9. **Append-only tables (Q9).** The runtime role has only `INSERT` and
   `SELECT` on `organization_audit_events` and `usage_records`. Audit
   redaction (#103) and usage-retention pruning go through two
   `SECURITY DEFINER` functions owned by the owner role —
   `redact_account_audit_events` and `prune_expired_usage_records` — each
   doing one thing; the runtime role has `EXECUTE` on them and nothing
   more. A database-lane test proves the runtime refusals.
10. **Grants are provisioned once (Q10).** Runtime grants are set with
    `ALTER DEFAULT PRIVILEGES FOR ROLE <owner>` in
    `ops/postgres/provision-roles.sql`; Prisma migrations never name a
    role. The script fails closed if any object in `public` is not owned
    by the tier's owner role — a `SECURITY DEFINER` function owned by a
    superuser would run as superuser.
11. **Cutover in one maintenance window (Q11).** About 15 minutes at a
    low-traffic hour chosen from `usage_records` and announced beforehand.
    Rollback is restoring the previous Vault secret versions and restarting
    the apps; `aihub-db` is left untouched. The runbook is
    [deploy-vps.md](../operations/deploy-vps.md).
12. **New passwords, then cleanup (Q12).** Every login on the new instance
    gets a new password. After 7 stable days the operator drops `aihub`,
    `aihub_sandbox` and the AIHUB-specific roles on `aihub-db`, after one
    final encrypted backup. Rotating `aihub_admin` belongs to the cluster
    owner as a follow-up issue, because other applications use it.
13. **#393 is delivered here (Q13).** The prune function
    (`prune_expired_usage_records`) computes its own 13-calendar-month
    cutoff internally and takes no cutoff argument.
14. **Role names (Q14).** `aihub_production_owner`,
    `aihub_production_runtime`, `aihub_sandbox_owner` and
    `aihub_sandbox_runtime` — the last keeps its old name but is no longer
    an owner.
15. **A separate migration bundle (Q15).** The owner credential lives at
    Vault path `secret/aihub/<tier>/database-migration`, rendered by that
    tier's Vault Agent into its own host directory
    (`AIHUB_MIGRATION_SECRETS_HOST_DIR` /
    `AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR`). Only `migrate` and
    `migrate-sandbox` mount it, and they stop mounting the runtime secrets
    directory. The runtime bundles hold only the runtime-role URLs.
16. **This record (Q16).** ADR-0246 amends ADR-0244. Follow-ups: an
    `aihub_admin` rotation issue for the cluster owner, and comments on
    #300 and #1084. #298 and #393 close with post-cutover evidence.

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
