# Historical assessment: pre-fix Prisma session timezones (#2354)

- Status: Inconclusive assessment, published 2026-12-13. No Production data or
  configuration was changed.
- Scope: AIHUB Production and Sandbox from the first serving release with the
  shared Prisma PostgreSQL adapter through the UTC-session fix.
- Related: [#2324](https://github.com/AiHub-Ecosystem/aihub-be/issues/2324),
  [#2349](https://github.com/AiHub-Ecosystem/aihub-be/pull/2349),
  [ADR-0240](../adr/0240-utc-sessions-at-the-shared-postgresql-boundary.md),
  [ADR-0097](../adr/0097-billing-statements-adjustments-and-closed-months.md)

## Disposition

**Inconclusive. Historical customer impact is neither demonstrated nor ruled
out.**

Repository history proves the code interval in which the shared Prisma adapter
could reinterpret JavaScript `Date` values through a non-UTC PostgreSQL session.
It does not prove which session timezone each historical connection actually
used. No retained repository evidence records the deployed database default,
role default, connection URL timezone option, environment `PGTZ`/`PGOPTIONS`, or
`pg_stat_activity`/`pg_settings` state for the interval. Current defaults and
stored timestamps cannot close that gap.

This is not a finding of zero impact. Billing records, expiry predicates and
closed-month evidence have not been shown to be unaffected.

## Method and evidence inventory

Evidence used, all read-only:

- Git history and source at the pre-fix release `6e5e745f` and fix release
  `a6d0f81`, plus the merge commit `b60d344` that introduced the shared
  `PrismaPg` boundary to a serving release.
- CD run logs and host-revision output from the GitHub Actions API for the
  releases that bracket the interval.
- The accepted design record in ADR-0240 and the prior reproduction in #2324.
- Repository configuration: `docker-compose.production.yml`,
  `ops/vault/templates/pgbouncer.ini.ctmpl`, `ops/postgres/provision-roles.sql`,
  and the shared client construction in
  `src/modules/persistence/infrastructure/prisma-client.ts`.

Not available or not used:

- Vault-held historical renders, host environment at each container start,
  Docker inspect history for replaced containers, database setting history, or
  PostgreSQL/PgBouncer session logs. These require separately authorized
  read-only access and may no longer exist.
- Any Production query, data export, backfill, replay, credit or month-close
  operation.

## Serving interval

The shared Prisma adapter entered the mainline in `76c0b833f`. Its first
verified serving deployment was merge commit
`b60d34476400635c94a37c0a936d8353d82017a0` (PR #542). The preceding serving
revision `21aa1dcf93d91c1ad1e4815b1afcdbd3d12f41e9` did not receive the
adapter: `76c0b833f` is an ancestor of `b60d344` but not of `21aa1dc`, and
`git grep PrismaPg 21aa1dc -- src` finds nothing.

This is a **known evidence boundary, not proof that no earlier deployment
occurred**. Serving revisions before `b60d344` have no retained CD run proving
the adapter was absent from Production, and `b60d344` is the earliest release
whose deployed revision was checked in this assessment. Any earlier direct
Compose deployment (the runbook's historical deployment mode) is part of the
unknown boundary.

| Tier       | Interval start (UTC) | Interval end (UTC)  | Duration           |
| ---------- | -------------------- | ------------------- | ------------------ |
| Production | 2026-10-12 07:30:25  | 2026-12-07 10:56:14 | 56 days 3h 25m 49s |
| Sandbox    | 2026-10-12 07:31:06  | 2026-12-07 10:57:19 | 56 days 3h 26m 13s |

Start evidence: CD run
[38217856517](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/38217856517)
recorded the Production cutover from `21aa1dc` to `b60d344` at
`2026-10-12T07:30:25Z`, then the Sandbox cutover at `07:31:06Z`.

End evidence: CD run
[47804489711](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/47804489711)
stopped the old Production container at `2026-12-07T10:56:04Z` and recorded the
cutover from `6e5e745` to `a6d0f81` at `10:56:14Z`; Sandbox cut over at
`10:57:19Z`. The post-deploy `ops/status.sh` observation at
`10:59:06–10:59:10Z` showed the fix revision healthy. It proves the deployed
revision, not the timezone of any earlier session.

These intervals bound **code exposure**, not proven timezone exposure. A non-UTC
serving session is the prerequisite for harm; no retained evidence establishes
or excludes one.

## Evidence matrix

| Path or interval                                                          | Classification                                           | Provenance and confidence limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serving releases before `b60d344` (before 2026-10-12 07:30:25Z)           | Not exposed through the shared Prisma adapter            | The deployed revision contained no `PrismaPg` client. Any unrelated PostgreSQL client is outside this path and was not assessed.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Production serving interval, 2026-10-12 07:30:25Z to 2026-12-07 10:56:14Z | Undetermined                                             | The adapter could serialize `Date` parameters without an offset. No retained database/role/URL/environment timezone provenance was found.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Sandbox serving interval, 2026-10-12 07:31:06Z to 2026-12-07 10:57:19Z    | Undetermined, separate data realm                        | Same code path; Sandbox records and credentials are separate from Production. No timezone provenance retained.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Runtime, control-plane write/read and email daily-budget clients          | Undetermined during the interval                         | All four roles used the shared factory and pool per distinct URL. The factory set pool capacity and timeouts but no `TimeZone`.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Scheduled Operator jobs and ad-hoc Operator commands                      | Undetermined                                             | The cron inventory at `6e5e745` already ran `quota`, `prune`, `report`, `ttl-audit`, `avatar-sweep`, `chart-upload-sweep`, `speaking-upload-sweep`, `notification-sweep`, `registration-sweep`, the PostgreSQL backup and the container watchdog. Scheduled jobs are short-lived invocations from the then-current app directory; their per-run image, environment and session state are not retained. Ad-hoc and long-lived Operator processes are likewise unrecorded. After the documented cutovers, only newly started updated clients carry the invariant. |
| Direct PostgreSQL connections                                             | Undetermined during the interval                         | No repository evidence of a conflicting database, role, URL or environment timezone option. Absence in repository configuration does not prove absence on the host.                                                                                                                                                                                                                                                                                                                                                                                             |
| PgBouncer transaction pooling                                             | Undetermined; no evidence it was enabled                 | The deployment default is `AIHUB_DATABASE_POOLER_ENABLED=false` and the runbook keeps it disabled until separate approval. The historical deployed value and any backend `TimeZone` state were not retained. The PgBouncer template's `connect_query` set timeouts only, not `TimeZone`.                                                                                                                                                                                                                                                                        |
| Email daily-budget SQL                                                    | Not timezone-sensitive for this statement                | `email_daily_send_budgets` computes its day with `statement_timestamp() AT TIME ZONE 'UTC'`; it does not pass a JavaScript `Date` into that boundary. This does not extend to other paths using the same client.                                                                                                                                                                                                                                                                                                                                                |
| Serving interval after the documented cutovers                            | UTC enforced for new and replacement managed connections | ADR-0240 implementation verifies UTC before lending a connection. This does not prove that every old process or connection was replaced.                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Impact assessment

### Billing membership

`PostgresBillingStatementRepository.snapshot` passes two JavaScript `Date`
values, the UTC half-open month bounds, into the Prisma query against
`usage_records.created_at`. Under a non-UTC session those offset-free parameters
can select a different set of rows. The prior reproduction showed a UTC+7 error
and a negative-offset error, including changed membership with an unchanged
count. Totals alone are therefore not evidence of correctness.
No fixed offset is assumed here: a later assessment must use the timezone
actually observed, including any daylight-saving transition in the interval.

Assessability: **none established**. The assessment could not identify an
affected Organization or month from independent retained evidence. Producing
that list requires the missing session provenance plus the original usage,
adjustment and closure evidence. No membership comparison is claimed here.

### Expiry and time predicates

The same serialization boundary serves predicates such as API-key expiry,
invitation expiry, idempotency lease expiry, and Speaking/Writing upload
expiry. These are not one behavior: some compare a supplied `Date` against
`now()` in SQL, others compare against application time. Each decision needs
the stored input, the session state at decision time, and the decision result.

Assessability: **none established**. No replay or customer action was generated
to reconstruct missing state. Possible exposure cannot be separated from
confirmed incorrect decisions without that evidence.

### Email daily budget

The daily-budget SQL derives `budget_date` from PostgreSQL time with an explicit
UTC conversion and does not take a JavaScript `Date` parameter. This bounds the
timezone-serialization risk for that specific statement; it does not make the
email client's other work or the rest of the shared pool safe. No historical
budget rows were inspected, and the email path also writes and compares
JavaScript `Date` values on `email_delivery_requests` lease and completion
columns through the same managed client. That path remains undetermined.

## Evidence needed to resolve the gaps

Each item is a read-only collection action requiring separate authorization:

1. Host and container provenance for every serving and background process in
   the interval: start time, image digest, stopped time, and environment values
   `PGTZ`, `PGOPTIONS` and `TZ`. Deploy logs and `.aihub-deploy-state` snapshots
   are the first candidates; replaced-container environment may already be gone.
2. PostgreSQL database and role settings in force at the time. Current
   `pg_database.datdba` settings and current role settings cannot prove history;
   look for retained configuration history or a backup restored into an
   isolated environment.
3. Connection route and role for each client: direct or PgBouncer, alias,
   login, and whether the pooler was enabled. Bracket this with the connection
   budget approval and deployment records.
4. Session-level evidence if retained: `pg_stat_activity`, `pg_settings` or
   connection logs. Ordinary query logs do not record `TimeZone`; do not infer
   it from a statement timestamp.
5. Original `usage_records`, `billing_adjustments`, `billing_month_closures`,
   and the request IDs around UTC month boundaries. Compare exact request
   membership, not only totals. Keep results in the approved restricted
   location.
6. Historical `email_daily_send_budgets` rows and the retained
   `email_delivery_requests` lease/completion timestamps for the interval, plus
   the session state that wrote them.
7. Retained runs of the scheduled Operator jobs and any ad-hoc Operator
   commands, including the app revision they executed.
8. For expiry, retained inputs and decision-time evidence. Do not synthesize
   missing rows or replay requests.

If items 1–3 cannot be recovered, the timezone classification remains
undetermined and no billing or expiry impact claim can be made.

## Reproduction

The commands below read repository history and CI run logs only. They do not
contact the host, query a database, or authorize Production access.

```bash
# Code and deploy bounds
git show -s --format='%H %ad %s' --date=iso-strict b60d344 a6d0f81
gh run view 38217856517 --log | grep -E 'Host revisions|cutover complete'
gh run view 47804489711 --log | grep -E 'Host revisions|cutover complete'

# Confirm the pre-fix boundary
git show 6e5e745:src/modules/persistence/infrastructure/prisma-client.ts
git grep -n 'TimeZone' 6e5e745 -- src ops docker-compose.production.yml || true
```

After authorized evidence collection, the billing comparison must use the
repository's exact half-open UTC month window and compare returned request IDs
or an equivalent retained membership proof with the original evidence. Do not
run a backfill, rewrite timestamps, or close/recompute a month in this
assessment.

## Preservation and follow-up

No original timestamps, usage records, adjustments or month closures were
modified. If later evidence establishes impact, follow ADR-0097 as amended:
record a separately authorized append-only adjustment naming the affected
requests or period, retain the original evidence, and correct a closed period
through the next open month. Source-clock work remains with #1990/#1991 and the
adoption-report predicate remains with #2175.

Owner action required before this assessment can move out of **inconclusive**:
name who holds the historical host/container, database-setting and deployment
evidence, and authorize read-only collection from those locations.
