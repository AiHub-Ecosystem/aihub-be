# AIHUB service-level objectives

These are internal operating objectives for Production, not customer SLAs.
The measurement window is a rolling 30 days; Sandbox is excluded from the
objectives. The application runs as a single instance on one shared VPS, so
host failure, maintenance, and resource contention can affect every journey at
once. A 99.5% gateway availability target accepts at most 3 hours 36 minutes
of gateway-owned unavailability per 30 days; it does not claim host
redundancy.

## Journeys and targets

| Journey                   | Gateway availability | Gateway overhead latency | AI Service success | AI Service latency                                                                    |
| ------------------------- | -------------------- | ------------------------ | ------------------ | ------------------------------------------------------------------------------------- |
| `graded_request`          | 99.5%                | 95% at or below 1 second | 99% per provider   | 95% at or below 30 seconds (90 seconds when deadline exceeds 60 seconds) per provider |
| `authentication`          | 99.5%                | 95% at or below 1 second | Not applicable     | Not applicable                                                                        |
| `organization_management` | 99.5%                | 95% at or below 1 second | Not applicable     | Not applicable                                                                        |
| `api_key_management`      | 99.5%                | 95% at or below 1 second | Not applicable     | Not applicable                                                                        |

The authentication journey includes the public `auth.*` routes, including
login and refresh. Organization management includes `organizations.*` except
`organizations.apiKeys.*`; API-key management includes that API-key route
family. Graded requests are catalog operations that call a model
(`isModelOperation(operation)` in `src/catalog/operations/operation-catalog.ts`:
grading and exercise creation). The Speaking read operations
(`speaking.v2.response-get`, `speaking.v2.part-get`, `speaking.v2.test-get`)
belong to no journey. The SLO metric uses only these fixed journey labels and
never labels a request with an organization, user, key, or raw URL.

The gateway availability numerator is successful responses; its denominator
is successful plus gateway-internal-error responses. Client errors and
`downstream_error` are excluded so bad input and provider outages consume only
their own budgets. AI Service success is measured only over successful and
`downstream_error` outcomes across every catalog operation for that provider:
`writing\..+` for AI Writing, and `speaking\..+` excluding
`speaking\.gradingJobs\..+` for AI Speaking (those routes only accept or poll a
job and make no provider call in the request). Provider errors are reported
independently from gateway errors.

Gateway latency is `max(total_ms - downstream_ms, 0)` for graded requests and
`total_ms` for routes that do not call an AI Service. The subtraction uses
the same request timing evidence as durable metering; negative rounding
difference is clamped to zero. When a `downstream_error` has no recorded
downstream wait, gateway overhead is unknown and is not observed, though the
request outcome is still counted. AI Service latency is the measured synchronous
downstream wait (`transport="worker"` is excluded). Operations with a catalog
deadline (`timeoutMs`) of 60 seconds or less target 95% at or below 30 seconds;
operations with a longer deadline target 95% at or below 90 seconds. Today the
90-second operations are `writing.v2.task1.grade`, `writing.v2.task2.grade`,
`writing.v2.progress-insights.get`, `speaking.v2.question-grading`,
`speaking.v2.part-grading`, and `speaking.v2.test-grading`. The 1-second gateway threshold is 303 ms above the
observed 30-day graded-request p95. The 99% provider success target is an
internal objective because AIHUB does not control provider availability.

## Measured baseline

Measured at `2026-10-25T02:44:43Z` from Production `usage_records`, using
successful rows from the preceding 30 days and the four graded operations active
then:

| Samples | Gateway overhead p50 | Gateway overhead p95 |
| ------: | -------------------: | -------------------: |
|     572 |                 7 ms |               697 ms |

The measurement query is:

```sql
SELECT
  count(*) AS sample_count,
  percentile_cont(0.50) WITHIN GROUP (
    ORDER BY GREATEST(total_ms - COALESCE(downstream_ms, 0), 0)
  ) AS p50_gateway_ms,
  percentile_cont(0.95) WITHIN GROUP (
    ORDER BY GREATEST(total_ms - COALESCE(downstream_ms, 0), 0)
  ) AS p95_gateway_ms
FROM usage_records
WHERE environment = 'production'
  AND outcome = 'success'
  AND created_at >= now() - interval '30 days';
```

This baseline covers metered graded requests; authentication and management
routes are measured by the live journey metrics after rollout, not by
`usage_records`.

Downstream wait of successful requests, measured on Production Prometheus
(v3.13.4) over the 28 to 30 days up to `2026-12-28`, as cumulative counts:

| Operation                                             | Samples | <= 30 s | <= 60 s | <= 90 s |
| ----------------------------------------------------- | ------: | ------: | ------: | ------: |
| `writing.v2.task1.grade`                              |     229 |      15 |     177 |     221 |
| `writing.v2.task2.grade`                              |      72 |      16 |      61 |      72 |
| `speaking.v2.question-grading`                        |     109 |      99 |     108 |     109 |
| `speaking.v2.part-grading`                            |       9 |       9 |       9 |       9 |
| `writing.v2.micro-exercises.create`                   |      39 |      38 |      39 |      39 |
| `writing.v2.practice-sessions.micro-exercises.create` |      40 |      40 |      40 |      40 |
| `writing.v2.micro-exercises.grade`                    |      18 |      18 |      18 |      18 |

## Exact SLIs

Replace `graded_request` with `authentication`, `organization_management`, or
`api_key_management` for the other gateway journeys. The SLO window query uses
`[30d]`; live alerts use the short windows in the next section.

### Coverage

AIHUB Prometheus keeps 35 days (ADR-0261), so the 30-day window is measurable
once the store has filled. Until then, a `[30d]` query reads only the samples
still retained and can report "at target" on a partial window. Read coverage
before the objective:

```promql
time() - prometheus_tsdb_lowest_timestamp_seconds
```

**Coverage under 30 days means the objective is unknown, never "at target".**
While an objective is unknown, the error-budget policy decides from the
incidents recorded in that window, and a critical burn-rate alert counts as
spent budget. The full window exists about 16 days after the raised retention
is deployed; no history is backfilled, and shared-Prometheus data is not
stitched in.

Gateway availability:

```promql
1 - sum(rate(aihub_critical_journey_requests_total{job="aihub-production-app",journey="graded_request",outcome="internal_error"}[30d]))
  / sum(rate(aihub_critical_journey_requests_total{job="aihub-production-app",journey="graded_request",outcome=~"success|internal_error"}[30d]))
```

Gateway overhead latency compliance (Prometheus 3 stores integer histogram
bucket bounds with `.0`, such as `le="1.0"`, `le="30.0"`, and `le="90.0"`):

```promql
sum(rate(aihub_gateway_overhead_duration_seconds_bucket{job="aihub-production-app",journey="graded_request",le="1.0"}[30d]))
  / sum(rate(aihub_gateway_overhead_duration_seconds_count{job="aihub-production-app",journey="graded_request"}[30d]))
```

AI Writing success and latency cover `operation=~"writing\\..+"` and exclude
`transport="worker"`:

```promql
1 - sum(rate(aihub_requests_total{job="aihub-production-app",operation=~"writing\\..+",outcome="downstream_error"}[30d]))
  / sum(rate(aihub_requests_total{job="aihub-production-app",operation=~"writing\\..+",outcome=~"success|downstream_error"}[30d]))

sum(
  sum by (operation) (rate(aihub_downstream_duration_seconds_bucket{job="aihub-production-app",transport!="worker",operation=~"writing\\..+",operation!~"writing\\.v2\\.task1\\.grade|writing\\.v2\\.task2\\.grade",le="30.0"}[30d]))
  or sum by (operation) (rate(aihub_downstream_duration_seconds_bucket{job="aihub-production-app",transport!="worker",operation=~"writing\\.v2\\.task1\\.grade|writing\\.v2\\.task2\\.grade",le="90.0"}[30d]))
)
  / sum(rate(aihub_downstream_duration_seconds_count{job="aihub-production-app",transport!="worker",operation=~"writing\\..+"}[30d]))
```

AI Speaking success and latency cover
`operation=~"speaking\\..+",operation!~"speaking\\.gradingJobs\\..+"` and
exclude `transport="worker"`:

```promql
1 - sum(rate(aihub_requests_total{job="aihub-production-app",operation=~"speaking\\..+",operation!~"speaking\\.gradingJobs\\..+",outcome="downstream_error"}[30d]))
  / sum(rate(aihub_requests_total{job="aihub-production-app",operation=~"speaking\\..+",operation!~"speaking\\.gradingJobs\\..+",outcome=~"success|downstream_error"}[30d]))

sum(
  sum by (operation) (rate(aihub_downstream_duration_seconds_bucket{job="aihub-production-app",transport!="worker",operation=~"speaking\\..+",operation!~"speaking\\.gradingJobs\\..+",operation!~"speaking\\.v2\\.question-grading|speaking\\.v2\\.part-grading|speaking\\.v2\\.test-grading",le="30.0"}[30d]))
  or sum by (operation) (rate(aihub_downstream_duration_seconds_bucket{job="aihub-production-app",transport!="worker",operation=~"speaking\\.v2\\.question-grading|speaking\\.v2\\.part-grading|speaking\\.v2\\.test-grading",le="90.0"}[30d]))
)
  / sum(rate(aihub_downstream_duration_seconds_count{job="aihub-production-app",transport!="worker",operation=~"speaking\\..+",operation!~"speaking\\.gradingJobs\\..+"}[30d]))
```

These queries make the provider identity explicit; the operation-to-provider
mapping is owned by `src/catalog/operations/operation-catalog.ts`.

### Speaking v2 worker dispatch baseline

Use these queries for a preliminary seven-day baseline of the Production
worker's observed success ratio and downstream wait distribution. Verify
sample coverage before interpreting the results. AIHUB Prometheus retains
35 days (ADR-0261), so after the store fills this baseline is available; until
then, apply the coverage rule above.
The attempt counter includes connection failures and in-flight timeouts.
The histogram filters to `transport="worker"` because synchronous question
grading shares the operation label.

```promql
sum(rate(aihub_worker_dispatch_attempts_total{job="aihub-production-app",operation="speaking.v2.question-grading",outcome="success"}[7d]))
  / sum(rate(aihub_worker_dispatch_attempts_total{job="aihub-production-app",operation="speaking.v2.question-grading"}[7d]))

sum by (le) (rate(aihub_downstream_duration_seconds_bucket{job="aihub-production-app",operation="speaking.v2.question-grading",transport="worker"}[7d]))
```

Synchronous v2 grading is covered by the provider objectives above (90 seconds
when `timeoutMs` exceeds 60 seconds; 30 seconds otherwise). Worker dispatch
(`transport="worker"`) remains outside these rules; #2201 owns the
accepted-job indicator, to be revisited when it closes.
[ADR-0159](../adr/0159-async-speaking-grading-job-on-v2-with-bullmq.md)

## Burn-rate alerts

Gateway availability and latency, and each provider's success and latency,
use two multi-window pairs against the rolling 30-day error budget:

- Fast burn: 14.4x over 5 minutes **and** 1 hour; critical.
- Sustained burn: 6x over 30 minutes **and** 6 hours; warning.

Because Production sees low traffic where one failure is a 100% error ratio,
provider alerts (availability and latency) and gateway latency alerts also
require at least 3 bad requests in their long window (1 hour for fast burn,
6 hours for sustained burn), checked as `> 2.5` against `rate() * window` to
account for `rate()` extrapolation. Gateway latency applies this count per
journey. Gateway availability alerts keep their ratio-only conditions.

The alert rules are in `ops/monitoring/alert.rules.yml`, with executable
examples in `alert.rules.test.yml` and `alert.rules.long.test.yml`. Provider rules name AI Writing or AI
Speaking. No traffic produces no ratio and does not burn the request-based
budget; edge availability is monitored separately.

## Error-budget policy

If any rolling 30-day Production objective falls below its target, the
repository maintainer and incident commander, `@lengocanh2005it`, pauses new
feature merges to `main`. Only fixes that restore reliability, security, or
data integrity may merge until every affected SLO is back at target. The
maintainer records the decision and recovery evidence on the active incident
or reliability issue.

While an objective is **unknown** (coverage under 30 days, see
[Coverage](#coverage)), the same policy applies, decided from the incidents
recorded in the window. A critical burn-rate alert counts as spent budget: if
one fired in the window, treat the budget as spent and pause merges until the
incident is closed and the window is re-read with full coverage.

This is a human-reviewed release policy; it is not enforced by a GitHub
branch rule.

See the [SLO alert runbook](aihub-observability.md#slo-alerts) for response
steps and the [alert catalog](alert-catalog.md) for the configured route.
