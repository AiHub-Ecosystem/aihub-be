# Quota reconciliation

This runbook describes the nightly command that restores Redis quota counters
from the durable `usage_records` table. Redis is only an admission heuristic;
the usage table is the billing and audit source of truth.

Usage retention is a separate 02:30 UTC maintenance job; see
[usage retention](./usage-retention.md). It must not be folded into this
reconciliation command.

## Schedule

Every application instance also runs a continuous scrubber, starting at the
next five-minute boundary anchored to the current UTC quota-month start and
repeating every five minutes. It checks quota-bearing organizations in the
current month and repairs drift only when `drift > max(ABS, 5% * pgCount)`.
Defaults are `ABS=0` and `PERCENT=5`,
configured by `AIHUB_QUOTA_SCRUBBER_INTERVAL_MS`,
`AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS`, and
`AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT`. A pass already in progress is
not overlapped; restart or downtime does not cause catch-up runs. Each repair
emits a structured `quota_reconciliation_drift_corrected` warning.

The CD-managed scheduled wrapper runs this command in the active Production and
Sandbox services once per day at 02:00 UTC. Run it manually through the same
wrapper so it gets the 15-minute per-deployment deadline, same-job lock, and
result logging:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh quota --dry-run true
```

The wrapper passes `--target production` or `--target sandbox` to the matching
CLI run. Review the preview before executing the write-enabled job. A direct
Production CLI preview is:

```sh
bun run cli quota:reconcile --target production --dry-run true
```

This deliberately reuses `quota:reconcile` for both modes: `--dry-run true`
previews and omitting the flag applies corrections. After review, repeat
without `--dry-run true` to repair the counters.

The wrapper uses a nonblocking same-job lock and a host-wide lock shared by all
scheduled job types. A second `quota` invocation logs
`skipped reason=already_running`; if a different job is active, `quota` logs
`deferred reason=host_job_active` and exits non-zero so the operator can rerun
it. See [`deploy-vps.md`](deploy-vps.md) for the cross-job policy.

The wrapper appends a summary or bounded failure stderr to
`~/aihub-ops-job.log`; Prometheus alerts on an attention summary, a non-zero
exit, and a missed healthy run. An attention result means the Redis value did
not match the durable count before the command repaired it.

## What it reconciles

One command run captures one UTC month boundary and selects every organization
whose `monthly_request_quota` is not `null`, including suspended organizations.
Organizations with no billable usage receive a counter value of `0`.

The billable total is:

```sql
SUM(billable_requests) FILTER (WHERE outcome = 'success')
```

The window is half-open: `created_at >= month_start` and
`created_at < next_month_start`. Successful records marked
`quota_unverified` are still billable evidence and are included. Failed or
non-billable records are not counted.

For each organization, the command overwrites:

```text
aihub:v1:quota:<organization_id>:<YYYY-MM>
```

with the durable total and a 40-day TTL. Organizations without a quota are
skipped because they do not create quota counters.

Each correction is one atomic Redis `SET ... EX` with a 40-day TTL, not a
compare-and-set against the earlier read. A request increment between the read
and overwrite can be lost temporarily; the next pass repairs it from durable
usage.

The finalizer also keeps a per-organization spend set beside the counter. Its
members are digests of request IDs and it expires with the counter's 40-day
TTL. It is protection state, never billing evidence, and does not replace this
reconciliation: a crash between the increment and the usage insert is still
repaired from `usage_records` on the next pass.

The set accepts at most 16,384 members per Organization and month. A new
request at capacity does not add a claim or change the quota counter; finalizing
it stores the successful usage as `quota_unverified`. The metric
`aihub_quota_spend_idempotency_capacity_reached_total` counts these refusals
without Organization or request labels. Existing claims remain so a retry
cannot be counted twice. Rebuilding or reconciling the counter from PostgreSQL
restores the durable count, but does not clear a full spend set: distinct IDs
remain `quota_unverified` for that month until the set expires. The next month
uses a separate set. Existing sets already above the cap are left intact to
preserve their claims and stop growing; their TTL drains them.

The background scrubber uses the configured drift threshold before writing.
The manual `quota:reconcile` command has no threshold: it rewrites every key,
including zero counters and the 40-day TTL, making it the operator path for
exact reconciliation and retained-month backfills.

`--never-lower true` is the restore path ([#2440](https://github.com/AiHub-Ecosystem/aihub-be/issues/2440),
[ADR-0265](../adr/0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md)):
a restore leaves the database older than Redis, so this mode raises a missing
or lower counter to the durable count and keeps a higher surviving one,
emitting `quota_reconcile_never_lower` with `outcome: preserved` or `raised`.
A missing key reports `redis_count: null`, never zero. The default without the
flag is unchanged for the daily job.

## Invalid counters

The normal nightly command and scrubber treat a nonnumeric, negative,
noninteger, noncanonical, out-of-range, or wrong-type Redis counter as drift.
They overwrite it from durable usage even when the numeric drift threshold
would otherwise suppress a repair, including when the durable count is zero.
The correction event carries `redis_count: null`, `redis_count_invalid: true`,
and `drift_requests: null`. No raw invalid value is retained in the event or
written to a log. Valid numeric corrections keep their existing output shape.

An invalid counter counts toward `drifted_organizations`. The summary's
`drift_requests` sums only known numeric differences; it does not estimate a
difference for an invalid value. Such a repair still makes `status: attention`
even when the numeric total is zero. A dry-run emits the corresponding
`quota_reconciliation_drift_preview` without changing the invalid key.

The restore-only `--never-lower true` mode cannot establish a surviving
counter's lower bound from a corrupt value. It reports that Organization as
failed, preserves its key, and continues with healthy Organizations rather
than guessing a value that could lower surviving usage (ADR-0265, ADR-0275).

## Rerun and backfill

The default target is the current UTC calendar month. An operator may rerun a
retained month through the host wrapper, preserving the per-deployment deadline,
same-job lock, and result log:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh quota --month 2026-09 --dry-run true
```

`--month` must be strict `YYYY-MM`, cannot name a future month, and is limited
to the current month plus the 12 preceding retained calendar months. Reruns
are idempotent: the same Postgres evidence produces the same counter values.
The dry-run reports the selected month, each organization's durable count and
quota, plus aggregate Redis drift, without overwriting Redis. After review,
repeat the wrapper command without `--dry-run true` to write the counters.

## Output and exit codes

Successful key writes emit JSON lines to stdout. Each organization line has
the following shape:

```json
{
  "event": "quota_reconciled",
  "organization_id": "org_01J...",
  "month": "2026-09",
  "billable_count": 42,
  "quota": 100,
  "over_quota": false,
  "excess": 0
}
```

The final summary reports how many organizations and request units differed
before the overwrite. Any repaired or previewed drift needs attention;
a missing Redis key is counted as zero before comparison.
The exact comparison happens before each overwrite, so a small difference can
also include requests still in flight during the run.

```json
{
  "event": "quota_reconcile_summary",
  "month": "2026-09",
  "reconciled": 1,
  "over_quota": 0,
  "drifted_organizations": 1,
  "drift_requests": 42,
  "status": "attention",
  "failed": 0
}
```

An organization whose durable count has reached its quota is reported with
`over_quota: true` and `excess` set to the difference, which is 0 at the exact
boundary. An organization with no billable requests in the month is never over
quota: a quota of 0 means it has no Production access yet
([ADR-0271](../adr/0271-a-zero-production-quota-means-no-production-access.md)).
The summary's `status` is `attention` when any of `drifted_organizations`,
`drift_requests`, `over_quota`, or `failed` is positive, otherwise `healthy`.
Invalid-counter repairs and partial failures therefore cannot look healthy
just because the numeric drift total is zero. Over-quota policy is never
changed automatically.

An over-quota organization is not necessarily over-billed. `billing:statement`
caps an Organization with Hard stop and a non-null quota at that quota for the
UTC month, and prints a `billing_statement_over_quota` line for what was served
past it and is not billed (ADR-0260). An Organization without Hard stop is
billed for everything it was served, so read the statement before treating
`over_quota` as a billing incident.

Months closed before the cap shipped stored an uncapped total. Re-reading one
for a Hard stop Organization that overshot its quota now reports a
`billing_statement_difference` line (stored total against the capped current
total). That is the cap, not drift: the closure is never rewritten, and the
correction is an adjustment in the next open month if one is owed.

| Exit code | Meaning                                                                   |
| --------- | ------------------------------------------------------------------------- |
| `0`       | All selected keys were written; over-quota organizations may be reported. |
| `1`       | Postgres, Redis, configuration, or write failure.                         |
| `2`       | Invalid command arguments, including an invalid `--month`.                |

## Failure handling

The command validates its configuration and reads the complete Postgres
snapshot before writing any Redis key. A database or configuration failure
therefore causes no Redis mutation. Redis reads and writes happen sequentially.
A key-specific failure emits `quota_reconcile_failed`, increments the final
summary's `failed` count, and leaves later Organizations eligible for repair.
After the pass the command emits its summary and exits `1` if any Organization
failed, so scheduled-job alerts remain active. The scrubber uses the same
repair loop and reports `quota_reconciliation_partial_failure` on failure.

A connection failure, command timeout, unconfigured client, or server-wide
Redis refusal (such as `LOADING`, `CLUSTERDOWN`, or `READONLY`) stops the pass
at the first affected Organization, avoiding a timeout for every remaining
Organization. The summary counts attempted failures; Organizations after an
early stop were not attempted. Earlier repairs remain applied. Fix the
dependency and rerun the same month; the rerun is the repair.

Do not run overlapping cron owners. The host wrapper serializes all scheduled
job types on this VPS with a local host-wide lock; direct CLI runs or runs from
another host are not covered by a distributed lock. A live request or a second
run can race with an overwrite; the next reconciliation run repairs the
heuristic, while `usage_records` remains authoritative during that consistency
window.

When an organization is reported over quota, inspect the durable records and
the Redis outage/run logs. Do not automatically disable API keys, change the
quota, or enable `hard_stop_on_quota`; those are deliberate operator actions.
Make such a change with `org:set-terms`, never with SQL: the command records the
audit event and purges the cached keys. See
[Production access for an Organization](deploy-vps.md#production-access-for-an-organization).

## After a quota change

The counter holds only the month's usage; the quota is read with the API key. A
raised or lowered quota therefore applies to the next request that sees the new
terms, and the count stays. An Organization that had no quota has no counter:
its first request under the new quota rebuilds the count from `usage_records`.

One case needs a reconciliation. While the quota is `none`, usage is recorded
but the counter does not move. If the Organization already had a counter and
receives a quota again in the same month, that usage is missing from it, so
admission can let too many requests through. The scrubber repairs the counter at
its next five-minute pass when the gap is over its drift threshold, and the
nightly run repairs any gap. To repair it at once, run the reconciliation above:
preview it first, then apply it. A Hard stop still caps the bill
([ADR-0260](../adr/0260-hard-stop-caps-the-bill-and-the-quota-gate-is-best-effort.md)).

## Sustained unverified quota

`AIHUBQuotaUnverifiedSustained` fires when
`aihub_quota_unverified_records{hard_stop="false"}` stays above zero for
fifteen minutes. The gauge counts `usage_records` rows with
`metering_status = 'quota_unverified'` and `created_at` in the last fifteen
minutes, read from PostgreSQL at scrape time, so the alert means that AIHUB
keeps recording usage it could not check against a quota. One burst leaves the
window before the alert fires.

An Organization without Hard stop is admitted while its counter cannot be
read, and that usage is billable (ADR-0260). Nothing bounds it by the quota
until the counter is back. An Organization with Hard stop fails closed and its
bill is capped, so its records appear on the gauge under `hard_stop="true"`
and never alert.

Limits of the count:

- **A counted record may also have lost its usage.** `metering_status` keeps
  one value by precedence, and `quota_unverified` comes first (ADR-0016). Check
  `aihub_metering_incomplete_total` and `usage:report` for the same window.
- `hard_stop` is the Organization's current setting. Changing it moves that
  Organization's records from the last fifteen minutes to the other label. A
  record whose Organization row is missing counts as `hard_stop="false"`.
- `created_at` of a Speaking grading job's record is when its dispatch started,
  so a slow job spends less than fifteen minutes in the count.
- A failed query removes the series instead of reporting zero. If the metric is
  absent, check PostgreSQL before concluding that quota is verified.

The record does not say whether the counter failed at admission or at the
increment after the result. Look at the evidence around it:

1. `aihub_redis_unavailable_total{seam="quota"}` rising means the quota counter
   could not reach Redis. Restore Redis first.
2. `aihub_quota_counter_seeds_total{outcome="failed"}` rising means a missing
   counter could not be rebuilt from `usage_records`. Check PostgreSQL.
3. `quota_unverified` on `speaking_grading_jobs` means the job was already
   unverified when it was admitted.

   ```sql
   SELECT job_id, organization_id, created_at
   FROM speaking_grading_jobs
   WHERE quota_unverified
     AND created_at > now() - INTERVAL '1 hour'
   ORDER BY created_at DESC;
   ```

To list the affected Organizations:

```sql
SELECT u.organization_id, u.operation, o.monthly_request_quota,
       COUNT(*) AS records, SUM(u.billable_requests) AS billable
FROM usage_records AS u
LEFT JOIN organizations AS o ON o.id = u.organization_id
WHERE u.metering_status = 'quota_unverified'
  AND u.created_at > now() - INTERVAL '1 hour'
  AND COALESCE(o.hard_stop_on_quota, false) = false
GROUP BY 1, 2, 3
ORDER BY records DESC;
```

Once the counter is readable, run [the reconciliation](#schedule) with
`--dry-run true`, review it, then run it to restore the counts and see which
Organizations are over quota. Records already written keep `quota_unverified`:
they are valid billing evidence and are never rewritten. The alert clears once
no such record is newer than fifteen minutes.

## Safety and verification

Output may contain organization IDs and aggregate counts only. Never log API
keys, tokens, assertions, request bodies, essays, connection strings, or raw
Redis/Postgres errors.

Run the focused CLI/reconciliation tests while iterating, then run:

```sh
bun run check:changed
```
