# ADR-0266: Postgres backups are copied to a second off-host location under another provider account

- Status: Accepted; single recipient and monthly host-run rehearsal amended by [ADR-0286](0286-backups-write-once-multi-recipient-off-host-rehearsal.md)
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (round 1 Q1-Q9 and round 2 Q1-Q3) for #1748.
- Related issue: [#1748](https://github.com/AiHub-Ecosystem/aihub-be/issues/1748)
- Amends: [ADR-0165](0165-production-availability-and-single-host-risk.md)
  (the restore path no longer depends on one storage account)

## Context

Every Postgres backup AIHUB keeps lives in one Cloudflare R2 bucket, written by
`scripts/ops/backups/backup-postgres.sh` from the CD-managed crontab at minute
47 of every hour. Losing access to that account (provider outage, account
lockout, accidental bucket deletion) erases the only off-host restore path,
and it matters exactly when a restore is needed. The 2026-11-07 DR/BC audit
found this as the only DR gap without an open tracking issue: two storage
media and two locations exist, but the different-provider leg of 3-2-1 does
not.

The dump is encrypted with `age` on the host and the private key never
reaches it, so a copy at a second provider is not more readable than the
first. The backup reports to Prometheus through textfile metrics as task
`postgres-backup`, and the generic `AIHUBScheduledJobFailed` /
`AIHUBScheduledJobMissed` rules alert on it by label. The rehearsal script
reads the newest object from `r2:$R2_BUCKET/hourly/$DB/` and runs by hand.

## Decision

- **One ADR.** A new ADR (this one) records the second-location decision,
  its failure semantics and its retention, and amends ADR-0165.
- **The second location is a different provider account, ideally a different
  provider.** The rclone remote is named `secondary` and configured as a
  plain S3-compatible endpoint (no provider-specific setting). Nothing in the
  script depends on the provider's name.
- **Configuration stays in the existing file.** `~/.aihub-backup.env`
  (mode 0600) gains `SECONDARY_ENDPOINT`, `SECONDARY_ACCESS_KEY_ID`,
  `SECONDARY_SECRET_ACCESS_KEY` and `SECONDARY_BUCKET`. The R2 variables keep
  their names so the current host configuration does not break. Both copies
  use the same `AGE_RECIPIENT`; the private key stays off the host, and key
  rotation and multi-person decryption belong to #837.
- **Every dump goes to both legs.** Each dump is uploaded from the local file
  to `hourly/` on the primary and on the secondary. On the secondary, the
  `daily/` and `monthly/` objects are copied from the secondary's own
  `hourly/` object, mirroring the logic the primary already has. Neither leg
  depends on the other.
- **Failures are per leg and never masked.** The run exits non-zero when any
  leg fails for any database. The secondary records its own textfile metrics
  as task `postgres-backup-secondary` (success with `max_age`, or failure), so
  the existing generic alerts name which leg failed with the same immediacy as
  the primary. No retry loop is added; rclone's default retries run first and
  a run fails only if they are exhausted.
- **Retention is the same on both sides.** The secondary keeps the same
  prefix layout and uses that provider's lifecycle rules (48 hourly, 30
  daily, 12 monthly). Script-side pruning on the secondary is added only if
  its provider offers no lifecycle rules.
- **Backfill is a one-time operator step.** When the secondary is first
  enabled, an operator copies the objects the primary currently holds with
  `rclone copy`. It is not scheduled and adds no code.
- **The rehearsal covers both legs.** `restore-postgres-rehearsal.sh` takes a
  source parameter (`primary` by default, `secondary` when asked) and selects
  the newest object in `hourly/$DB/` with the same logic either way. Both are
  run in the same monthly rehearsal recorded in `docs/operations/deploy-vps.md`.
- **Tests and docs move with it.** `backup-postgres.spec.sh` stubs the second
  remote and asserts both legs are called, that one leg failing fails the run,
  and that the secondary task metrics are written. `docs/operations/deploy-vps.md`
  documents the second location and its credential holder, and
  `docs/operations/aihub-observability.md` lists the new task's missed window.

## Alternatives considered

- **A second bucket in the same Cloudflare account.** Rejected as the plan:
  it does not survive an account lockout. It remains the minimal fallback
  when no other provider account exists.
- **Sync the primary to the secondary after the fact.** Rejected: the
  secondary then depends on the primary being reachable, which is the exact
  failure this addresses.
- **Prune from the script on both sides.** Rejected: lifecycle rules already
  exist and are the smaller change; script pruning stays a conditional
  fallback.
- **A custom retry and queue for uploads.** Rejected: rclone already retries;
  a second mechanism would only hide failures the alert should show.

## Consequences

- The hourly backup run is longer and needs two credentials, kept in the same
  0600 file.
- The alerting table gains `postgres-backup-secondary` with the same 2 hour
  20 minute missed window as the primary.
- The restore path survives the loss of one storage account. The RPO stays
  about one hour; this changes which copy is readable, not how fresh it is.
- The rehearsal's monthly cadence now covers both legs, so a broken second
  leg is found by the rehearsal as well as by the alert.
