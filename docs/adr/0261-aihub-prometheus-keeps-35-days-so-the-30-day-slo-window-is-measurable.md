# ADR-0261: AIHUB Prometheus keeps 35 days so the 30-day SLO window is measurable

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q6) for #1960.
- Related issue: [#1960](https://github.com/AiHub-Ecosystem/aihub-be/issues/1960)
- Amends: [ADR-0126](0126-self-hosted-monitoring-recovers-without-history.md) (AIHUB Prometheus retention figures)
- Builds on: [ADR-0165](0165-production-availability-and-single-host-risk.md)

## Context

`docs/operations/slo.md` declares a rolling 30-day window. Every exact SLI
query reads `[30d]`, and the burn-rate multipliers and the "3 hours 36
minutes per 30 days" budget are derived from that window. The Prometheus that
evaluates AIHUB rules, `prometheus-aihub` on the monitoring host, starts with
`--storage.tsdb.retention.time=14d` and `--storage.tsdb.retention.size=512MB`.
Nothing federates or remote-writes AIHUB series to a longer store.

A `[30d]` query reads only the samples that are still retained. An incident 20
days ago therefore leaves the denominator, a 30-day objective can read "at
target" while the true window is below target, and the error-budget policy
cannot trigger on the incident that spent the budget. The size cap can shorten
the window further, and does so silently.

Measured on 2026-12-14: the TSDB held 424 MB for about 14 days (about 30 MB per
day), close to the 512 MB cap. The monitoring host's root filesystem was 96 GB
with 36 GB free.

## Decision

- **Keep the 30-day window; raise retention.** `prometheus-aihub` runs with
  `retention.time=35d`, which is the window plus five days of margin, and
  `retention.size=2GB`, which is about twice the projected 35-day size. The
  monitoring-host disk budget for AIHUB Prometheus is 2 GB plus its WAL. The
  existing host-disk alert stays the filesystem guard. `mem_limit` is
  unchanged.
- **A size-triggered deletion is an alert.** Prometheus scrapes itself as job
  `aihub-prometheus`. `AIHUBPrometheusRetentionBySize` (warning) fires when
  `prometheus_tsdb_size_retentions_total` increases, because the size cap has
  then deleted blocks younger than the time limit.
  `check-monitoring-config.cjs` asserts `retention.time` of at least 31 days
  as well as the size value.
- **A short store never reads as "at target".** `slo.md` gives a coverage query
  (`time() - prometheus_tsdb_lowest_timestamp_seconds`). An objective whose
  coverage is under 30 days reports **unknown**. While an objective is unknown,
  the error-budget policy decides from the incidents recorded in that window:
  a critical burn-rate alert counts as spent budget.
- **No history backfill.** The raised retention applies going forward. The full
  window exists about 16 days after deployment, and objectives report unknown
  until then. The shared Prometheus does not carry AIHUB's SLI series the same
  way, so its data is not stitched in.

## Alternatives considered

- **Shrink the SLO window to 14 days.** Rejected: the burn-rate multipliers and
  the budget would have to be re-derived, a 14-day window is too short for the
  merge-pause policy to mean anything, and the size cap would still shorten it
  silently.
- **Remote-write or federate to a longer store.** Rejected: there is no longer
  AIHUB store to write to, and about 1 GB of local disk solves the problem.

## Consequences

- ADR-0126's AIHUB Prometheus figures change from 14 days/512 MB to 35 days/2
  GB. Its no-off-host-backup decision is unchanged: losing the monitoring host
  still loses the window.
- `slo.md`, `aihub-observability.md` and `alert-catalog.md` record the same
  retention, coverage rule and alert.
- The change takes effect only when it is deployed to the monitoring host,
  which is a separate release step.
