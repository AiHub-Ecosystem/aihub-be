# ADR-0286: Backups are write-once, encrypted to several recipients, and rehearsed off-host on a schedule

- Status: Accepted; implemented (#2454 stages 1 and 2); human Environment setup and object-lock rules for `hourly/`, `daily/`, and `monthly/` (#2450) pending
- Date: 2026-12-27
- Approval: Approved by the AIHUB owner during the design session for [#837](https://github.com/AiHub-Ecosystem/aihub-be/issues/837) on 2026-12-16, recorded in [#2454](https://github.com/AiHub-Ecosystem/aihub-be/issues/2454).
- Amends: [ADR-0165](0165-production-availability-and-single-host-risk.md), [ADR-0266](0266-postgres-backups-are-copied-to-a-second-off-host-location.md)
- Related issues: [#837](https://github.com/AiHub-Ecosystem/aihub-be/issues/837), [#2450](https://github.com/AiHub-Ecosystem/aihub-be/issues/2450), [#2451](https://github.com/AiHub-Ecosystem/aihub-be/issues/2451), [#2454](https://github.com/AiHub-Ecosystem/aihub-be/issues/2454), [#2436](https://github.com/AiHub-Ecosystem/aihub-be/issues/2436)
- Related ADRs: [ADR-0088](0088-prisma-for-control-plane-persistence.md), [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md), [ADR-0267](0267-a-production-release-waits-for-one-named-human-approval-in-github.md), [ADR-0276](0276-a-postgres-backup-carries-a-manifest-from-its-own-snapshot.md)

## Context

Previously, Postgres backups were encrypted to a single `age` recipient, and `restore-postgres-rehearsal.sh` ran manually over SSH on the Production host:

- Piping the `age` identity over SSH into Production host process memory contradicted the runbook rule that the private key never reaches the host.
- The decrypted dump was written as a plaintext temporary file on the Production host, cleaned up only by an `EXIT` trap.
- Rehearsals only checked the newest hourly dump, compared restored row counts with the live database (which can admit incomplete dumps and reject valid dumps after legitimate retention pruning), and never checked dump age.
- The rehearsal used the mutable `postgres:16-alpine` tag with an environment override, had no duration bounds on R2 calls, recorded nothing monitoring could read, and alerted on nothing. The last successful rehearsal on record is 2026-10-18.
- Nothing checked that the R2 bucket lock and lifecycle rules still matched the stated retention.

This ADR replaces the single-recipient and monthly host-run rehearsal clauses in [ADR-0165](0165-production-availability-and-single-host-risk.md) and [ADR-0266](0266-postgres-backups-are-copied-to-a-second-off-host-location.md).

## Decision

- **Write-once retention and drift checking.** Security journal objects under `journal/` are protected by a bucket lock rule and a 400-day lifecycle rule. Backup prefixes (`hourly/`, `daily/`, and `monthly/`) currently have lifecycle rules (48 hourly, 30 daily, 12 monthly) but no object-lock rule yet; write-once lock rules for those prefixes are tracked by [#2450](https://github.com/AiHub-Ecosystem/aihub-be/issues/2450) (open). A daily CI job (`.github/workflows/restore-rehearsal.yml`) compares the live lock and lifecycle configuration with `ops/backups/r2-bucket-rules.json` using a read-only Cloudflare API token and fails on any difference.
- **Multiple `age` recipients.** `AGE_RECIPIENT` in `~/.aihub-backup.env` keeps its name and may contain one or more space-separated `age1...` recipients (custodians and the rehearsal key). Empty lists, entries that are not `age1...` identifiers, and duplicate entries are rejected before any upload. `backup-postgres.sh` encrypts both the dump and its matching Backup manifest to every configured recipient and records one `sha256:<16 hex>` fingerprint per recipient in the manifest's `recipients` array (byte-for-byte unchanged for a single recipient). `ship-security-journal.sh` uses the same shared parser and encrypts journal batches to every recipient.
- **Off-host, scheduled rehearsal.** `scripts/ops/backups/restore-postgres-rehearsal.sh <aihub|aihub_sandbox> <hourly|daily|monthly|random-daily>` runs on an ephemeral GitHub-hosted runner rather than the Production host. A scheduled workflow (`.github/workflows/restore-rehearsal.yml`) runs it weekly for both databases, rotating newest hourly (week 1), newest daily (week 2), newest monthly (week 3), and a random daily (week 4) via `scripts/ops/backups/rehearsal-tier.mjs`, reporting each outcome through a forced-command SSH key (`scripts/ops/backups/record-restore-rehearsal.sh`) into textfile metrics so missed and failed alerts fire (`8`-day `max_age` for `restore-rehearsal`, `2`-day `max_age` for `backup-bucket-rules`).
- **Selection and age limits.** Only complete `.dump.age`/`.manifest.age` pairs are eligible; `hourly`, `daily`, and `monthly` select the newest complete pair in that prefix, and `random-daily` selects a random complete pair in `daily/`. No eligible complete pair fails with `reason=no_dump` (adding `detail=manifest_missing` when dumps exist without a matching manifest). Measured against the pair's actual per-database Restore point:
  - `hourly`: maximum age `8400` s (2 h 20 m, matching `postgres-backup` missed threshold);
  - `daily`: maximum age `93600` s (26 h);
  - `monthly`: maximum age `2764800` s (32 days);
  - exceeding the limit fails with `reason=stale_dump`.
  - For `random-daily`, the freshness limit does not apply; the selected pair only has to lie in the past (`loss_window_seconds >= 0`) and within the 30-day retention plus one day (`31 * 86400` = `2678400` s).
- **Manifest validation and completeness.** Before restoring, the rehearsal decrypts the manifest, requires `schema_version` `1` (unsupported versions fail with `reason=manifest_unsupported_version`), validates source `database`, `dump_object`, and `restore_point` against the object name (mismatches fail with `reason=pair_mismatch_*`), and verifies the downloaded ciphertext size (`reason=dump_size_mismatch`) and SHA-256 digest (`reason=dump_digest_mismatch`). It restores into a disposable Postgres container with `--network none` and resource limits using the exact digest-pinned image from `docker-compose.production.yml` with no environment override; `scripts/ci/image/check-image-digests.ts` fails if the two references differ. After restoring, it runs `scripts/ops/backups/backup-snapshot.sql` directly (no second copy of the SQL) and requires exact equality on the schema-qualified table inventory, every table's row count, and the newest applied `schema_migrations` entry (`applied_at DESC, filename DESC`, updating `backup-snapshot.sql` to match [#2454](https://github.com/AiHub-Ecosystem/aihub-be/issues/2454) and [ADR-0088](0088-prisma-for-control-plane-persistence.md)). The live-database comparison is removed. Mismatches fail and log at most five table names per category without row data.
- **Runner hygiene and timeouts.** The `age` identity arrives on stdin, is passed through a process-substitution pipe, is never written to disk, and never appears in arguments, container environment variables, or logs. R2 settings come from a mode-`0600` file; `AGE_RECIPIENT` and a host database container are not required. Every R2 call, decryption, restore, and count query is bounded by timeout. `EXIT`, `INT`, and `TERM` traps (using interruptible child execution) remove the disposable container and scratch directory even when signalled during a child command.
- **One key boundary.** The `age` private key never reaches the Production host — neither for a rehearsal nor for a real restore. For a real restore, the operator downloads and decrypts on their own workstation and streams the restore over SSH into the database container with no plaintext dump file written to the host.
- **Dedicated GitHub Environment.** Scheduled rehearsal credentials live in a dedicated GitHub Environment (`restore-rehearsal`) with no approval gate (the `production-release` environment requires approval under [ADR-0267](0267-a-production-release-waits-for-one-named-human-approval-in-github.md), which a schedule cannot wait for): a dedicated rehearsal `age` key, an Object Read-only R2 token, a Cloudflare API token with the account-level `Workers R2 Storage Read` permission (Cloudflare's REST API does not offer a configuration-only permission, so this token can list buckets, view bucket configuration, and read and list objects in every bucket of the account, though backups remain encrypted with `age`, the token cannot write or delete, and only the `bucket-rules` job receives it), and an SSH key restricted by `authorized_keys` `command=` solely to recording rehearsal results.

## Alternatives considered

- **Host cron with the `age` key on the Production host.** Rejected: violates the key boundary and lets a compromised Production host decrypt historical backups and journals.
- **Manual rehearsal runs.** Rejected: relies on human memory; the last successful rehearsal on record was 2026-10-18, leaving months without proof that backups restore.
- **Key escrow.** Rejected: adds another privileged custodian/service holding full decryption authority without solving automated scheduled execution or runner isolation.

## Consequences

- **Accepted security cost.** A dedicated GitHub Environment without a human approval gate holds a private key capable of decrypting a full Production dump, and full dumps are decrypted on GitHub-hosted runners during scheduled rehearsals.
- **What bounds that cost.**
  - The rehearsal uses its own dedicated `age` key, which can be removed from `AGE_RECIPIENT` independently of custodian keys so future backups are no longer decryptable by it.
  - The R2 credential is Object Read-only; it cannot overwrite or delete backups.
  - The GitHub Environment is restricted to `main`.
  - Decryption runs only on an ephemeral runner whose scratch directory is removed on `EXIT`, `INT`, and `TERM`.
  - Restoration runs inside a disposable Postgres container with `--network none` and resource limits (`--memory=1g`, `--cpus=1`, `--pids-limit=256`).
- **Operational follow-up.** Human setup for the `restore-rehearsal` GitHub Environment (secrets, `authorized_keys` entry, adding the rehearsal recipient to `AGE_RECIPIENT`, and first manual run) and the `hourly/`, `daily/`, and `monthly/` object-lock rules (`#2450`) remain pending. Until `#2450` locks exist, the daily bucket-rule drift check is expected to fail.
- **Legacy dumps.** Dumps created without a manifest remain available for explicitly selected historical restores, but cannot produce scheduled completeness evidence.
- **Snapshot migration ordering.** `scripts/ops/backups/backup-snapshot.sql` now orders `schema_migrations` by `applied_at DESC, filename DESC` instead of `filename DESC`. Both backup production and restore rehearsal execute this one file, so they agree on the newest migration; because `scripts/cli/migrate.mjs` applies migrations in ascending filename order, previously recorded manifests agree unless a migration was applied out of filename order.
