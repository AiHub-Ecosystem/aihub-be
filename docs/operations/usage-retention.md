# Usage retention

This runbook describes the nightly operator command that prunes durable
`usage_records` evidence after the agreed 13-calendar-month retention window.
The same run, with the same cutoff and batch size, also deletes
`dispatch_attempts` rows older than the cutoff, so the counts and checks below
apply to both tables. `usage_records` remains the billing and audit source of
truth inside that window; Redis quota counters and idempotency records are
outside this command.

## Schedule and scope

The CD-managed scheduled wrapper runs this command at **02:30 UTC**, after the
02:00 UTC quota reconciliation, in each enabled deployment. Run it manually
through the same wrapper to retain the 30-minute per-deployment deadline,
same-job lock, and result logging:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh prune --dry-run true
```

The wrapper passes the matching `--target production` or `--target sandbox` to
each CLI invocation. Review its preview before running the write-enabled job.
For a direct Production CLI preview:

```sh
bun run cli usage:prune --target production --dry-run true
```

After review, repeat without `--dry-run true` to delete the eligible rows.

The wrapper holds a nonblocking `prune` lock and the shared host-wide lock
across Production and Sandbox. A second `prune` invocation logs
`skipped reason=already_running`; if another job is active, `prune` logs
`deferred reason=host_job_active` and exits non-zero for an operator rerun.

Each invocation loads its selected database URL from the Vault Agent connection
snapshot. Production and Sandbox failures are independent; the wrapper continues
to Sandbox after a Production failure and records the result in
`~/aihub-ops-job.log`. Alert on a non-zero exit and on a missed run for either
container.

## Retention boundary

One run captures a UTC `retention_cutoff` by subtracting 13 calendar months
from the earlier of the process clock and the database clock at preflight.
Month-end subtraction clamps to the last valid day of the target month. The
JSONL `cutoff_source` is `process` or `database` to show which clock won. Only
rows with:

```sql
created_at < :retention_cutoff
```

are eligible. Rows exactly at the cutoff and future-dated rows remain. All
outcomes are subject to the same boundary; there is no billable/success
exception.

Dispatch attempts are pruned before usage records, because a usage record is
what keeps its attempt out of the `aihub_dispatch_attempts_unresolved` gauge.
The two rows of one request are stamped at different moments, so the cutoff can
fall between them. When a usage record is deleted, an attempt that only that
record resolved is deleted in the same transaction, even if the attempt is
slightly newer than the cutoff. It counts toward `dispatch_attempts_deleted`.
Attempts that are genuinely unresolved, or that recorded their own outcome,
stay until they pass the cutoff themselves.

## Safety and batching

Before the first production run:

1. Create and verify a `pg_dump -Fc` backup using the deployment backup runbook.
2. Run `./scripts/ops/host-jobs/host-scheduled-job.sh prune --dry-run true`
   and retain its per-deployment preview before enabling the nightly schedule.

The preview reports the cutoff and eligible counts for `usage_records`,
`dispatch_attempts`, and Writing chart revocation audit records. It does not
delete rows. A write-enabled run requires the exact target confirmation for
Production. It deletes at most 1,000 rows per transaction using
`(created_at, request_id)` as the keyset order and `FOR UPDATE SKIP LOCKED` for
accidental concurrent runs.
The host wrapper serializes wrapper invocations on this VPS with a local lock;
direct CLI runs or runs from another host can still overlap. A process
termination rolls back only the open batch; previously committed batches
remain deleted and a rerun is safe.

## Output and failure handling

Successful output is stable JSONL:

```json
{"event":"usage_prune_started","started_at":"2026-09-18T02:30:00.000Z","cutoff":"2025-08-18T02:30:00.000Z","cutoff_source":"database","batch_size":1000}
{"event":"usage_prune_completed","completed_at":"2026-09-18T02:30:04.000Z","cutoff":"2025-08-18T02:30:00.000Z","cutoff_source":"database","batch_size":1000,"batches":2,"deleted":1234,"dispatch_attempts_deleted":1200,"undelivered_responses_deleted":0,"status":"completed"}
{"event":"writing_chart_revocation_audit_prune_completed","started_at":"2026-09-18T02:30:04.000Z","completed_at":"2026-09-18T02:30:05.000Z","cutoff":"2024-09-18T02:30:04.000Z","cutoff_source":"database","batch_size":1000,"batches":1,"deleted":0,"status":"completed"}
```

The usage completion line is printed as soon as the usage deletes are committed.
The Writing chart revocation audit prune runs after it and reports its own
`writing_chart_revocation_audit_prune_completed` or
`writing_chart_revocation_audit_prune_failed` line, so the command can exit `1`
after a completed usage prune.

The scheduled wrapper copies each of these completion and failure lines to
`~/aihub-ops-job.log`. On a non-zero exit they follow the stderr tail as
`prune <tier> summary: {...}`; all other command output is left out of the log.

An operational failure emits a `usage_prune_failed` event with the cutoff,
batch count, deleted count, status, and a stable safe error code. It never
prints connection strings, SQL, raw Postgres errors, API keys, assertions, or
request data.

| Exit code | Meaning                                                   |
| --------- | --------------------------------------------------------- |
| `0`       | Completed, including an empty table or zero eligible rows |
| `1`       | Missing configuration, Postgres failure, or partial run   |
| `2`       | Invalid command arguments                                 |

Fix the dependency and rerun the same container command. Do not manually
rewrite Redis counters or invoke `idempotency:cleanup` as part of this
recovery; those are separate maintenance responsibilities.

## Restore and verification

Restore testing remains a separate operator exercise. Keep the backup until
the post-run checks and restore rehearsal policy are satisfied. Verify that:

- the JSONL completion event exists for each deployment database;
- the exit status is zero;
- a follow-up count finds no rows older than the captured cutoff;
- recent records and the quota reconciliation command remain unaffected.

See [quota reconciliation](./quota-reconciliation.md) for the adjacent 02:00
UTC maintenance job and [the VPS deployment backup runbook](./deploy-vps.md)
for backup and restore handling.
