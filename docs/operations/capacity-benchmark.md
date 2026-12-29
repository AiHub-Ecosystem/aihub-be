# Capacity benchmark

Run the repeatable gateway capacity benchmark from a local checkout:

```sh
bun run capacity:benchmark
```

The runner requires a clean Git checkout so the Docker image matches the commit
recorded in the report. It snapshots the k6 harness and its utility module into
the run artifact so every stage uses the same source. The report records the
resolved image ID and repository digest for every Compose image.

It starts a uniquely named Docker Compose project with a disposable Postgres
volume, Redis, the AIHUB container, a controlled AI Service stub, and a pinned
`grafana/k6:0.54.0` runner. The benchmark network is internal to Docker and has
no published ports. It does not call Production, Sandbox, AI Writing, AI
Speaking, Resend, or SeaweedFS. `docker compose down --volumes` removes only the
temporary project and its benchmark data volume after the run.

For baseline and calibration, k6 shares AIHUB's network namespace so it can
probe the loopback-only `/ready` endpoint at `127.0.0.1:3000`. Load and
`/health` still use `aihub:3000`. Isolation and pressure use a separate k6
network namespace as before. Readiness results from older runs that queried
`aihub:3000/ready` cannot establish dependency health.

The default AIHUB target is limited to 1.5 CPU and 768 MiB. The seed creates eight
synthetic Organizations with `max_concurrent=20`, 100,000 synthetic usage rows,
and one pre-verified MFA-disabled user per configured load VU plus one metrics
VU (257 users at the default 256 load VUs). Passwords use the current Argon2id
profile (`m=65536,t=3,p=1`). No registration, email, MFA, or outbound provider
call is part of the run. API keys, session tokens, and passwords are created
inside the temporary Docker volume and are removed when Compose tears the
project down.

The benchmark AIHUB service refuses `best-effort` requests after two event-loop
stalls of at least 200 ms within 60 seconds. It resumes after 20 seconds below
120 ms. Each stage reports the process CPU histogram count, sum, and cumulative
bucket counts for all samples at or above the 200 ms threshold.
Those values are cumulative snapshots since the AIHUB process started, not
per-stage increments; later stages include earlier qualifying samples, and an
AIHUB restart resets the counters.

The stub returns the checked-in AI Writing Task 1 and Task 2 response fixtures
and the checked-in AI Speaking response fixture for both Speaking transports.
Its fixed delay and deterministic error rate are configurable. It serves AI
Writing on port 8080 and AI Speaking on port 8081, because Production reaches
the two services at separate origins and the gateway keeps one 10-connection
pool per origin; one shared stub origin would halve that ceiling. A local TCP
proxy adds 30 ms in each direction to Redis by default, for a configured 60 ms
round trip. The report records the configured RTT; it is not a one-way delay.

The default run measures each grading route alone, then a 50:50 Writing and
Speaking mix split evenly across the four routes. Before each refresh-containing
stage, the harness restores synthetic refresh-token state so rotation from a
prior stage cannot turn later requests into reuse failures. It then measures
password login, refresh, and Web Session exchange alone, then mixes those auth
routes with grading in an interleaved 75:25 target schedule. The report records
each route's share of returned API responses for every stage, including a stage
that ends partway through the 16-request cycle. Within each full cycle, login
is 50% of auth requests, refresh 25%, and Web Session exchange 25%.
The default rate stages are 4, 8, 16, and 32 requests per second. The base
hold duration is 15 seconds, but grading stages are lengthened to collect at
least 1,000 responses for every grading route in that stage. The report marks
any route below that minimum as inconclusive and excludes the stage from its
highest passing rate. Mixed grading gives each route one quarter of the offered
rate. The auth-and-grading schedule gives each grading route 3/16 of the
offered rate. Auth-only stages keep the configured base duration.
The auth-and-grading schedule places one auth request in every four-request
block. k6 allows each load iteration up to 65 seconds after the arrival window
to finish, matching the longest 60-second operation deadline plus a five-second
margin.
After those measurements, the runner selects one mixed grading overload stage
above the highest configured rate. It then holds the mixed profile at the
highest measured passing rate long enough to collect the minimum samples and
confirm recovery after offered load drops. If no mixed stage passes, recovery
and scheduled-job contention are skipped and marked unavailable in the report.
The stage rates and base hold duration can be changed with
`BENCHMARK_STAGE_RATES_RPS` and `BENCHMARK_DURATION`. The per-route sample
minimum uses `BENCHMARK_MINIMUM_GRADING_SAMPLES`. Redis RTT, stub latency, stub
error rate, and maximum VUs use `BENCHMARK_REDIS_RTT_MS`,
`BENCHMARK_STUB_LATENCY_MS`, `BENCHMARK_STUB_ERROR_RATE`, and
`BENCHMARK_MAX_VUS`.

The `Capacity benchmark` GitHub Actions workflow runs only through
`workflow_dispatch`. It runs three repetitions at 8, 16, 32, and 64 offered
requests per second, in parallel, each on its own fresh `ubuntu-24.04`
GitHub-hosted VM, so the p99 spread includes VM-to-VM variance. A summary job
then combines them. Each repetition uses the same 1,000
sample minimum, 60 ms Redis RTT, and 2,000 ms stub latency. It is not a pull
request gate. The workflow records the runner hardware and Docker engine,
uploads each raw JSON result, and includes the p99 min/median/max spread across
repetitions in the Actions summary and artifact. Its runner is 4-vCPU; record
that shape when comparing the measured 1.5-CPU AIHUB container with the shared
2-vCPU Production host. The result is not an exact Production capacity claim.

The `calibration` profile collects evidence for #2567 on three independent
runners. Each runs one stage against a fresh app and writes `calibration.json`
in its raw artifact. The repetition number selects a different experiment:

| Repetition | AIHUB CPU | Workload           | Offered RPS | Duration | Stub delay |
| ---------- | --------- | ------------------ | ----------- | -------- | ---------- |
| 1          | 1.5       | `auth_and_grading` | 64          | 900 s    | 2 s        |
| 2          | 1         | `auth_and_grading` | 64          | 900 s    | 2 s        |
| 3          | 1.5       | `writing_task1`    | 96          | 120 s    | 40 s       |

Check `completeLoadDelivery`, `run.completedRequests` and `run.droppedIterations`
before interpreting the offered rates. Report any shortfall. For each CPU limit
use `run.processPressureEventLoopCpu` once per successful runner. Keep limits
separate. Under the proposed ADR-0280 amendment fewer
than 20 stalls in any distribution means more data is needed. A successful
collection does not approve a threshold or replace the final three-runner
baseline and isolation checks.

`run.probes.readiness.failuresByCause` splits failed probes into bounded
`postgres`, `redis`, `both`, `unknown_503`, `other_http` and `transport` counts.
Only the three known Postgres dependency names and `redis` are inspected;
response bodies, database names and error details are not recorded. A dependency
reported down does not by itself distinguish a server outage from a saturated
application connection pool. Compare these counts with pool waiting and sign-in
errors before changing readiness or capacity policy.

The third arm drives eight Organizations against one Writing origin. Read
`run.fairQueueDepthPeak`, `run.processRssPeakBytes` and `run.processHeapPeakBytes`
together. These are sampled maxima at one-second intervals and can miss short
peaks. The queue gauge measures the largest individual origin queue, separately
from the HTTP connection pool. This arm does not set a global waiter limit.

The workflow's `cpu-profile` profile runs the 32 and 64 requests-per-second
stages once and enables Node's built-in CPU profiler in the AIHUB container.
After graceful shutdown, the runner uploads the `.cpuprofile` with the raw
results. The profile spans startup and all workload scenarios, so use its
timestamps with the stage metrics before attributing a hotspot to one route.
Profiler overhead makes this a CPU attribution run, not a latency baseline.

Before each stage except recovery, the runner waits for process pressure to end
and all downstream queues to drain. This prevents overload in one stage from
causing refusals in the next. The run fails if the wait exceeds two minutes.

During each stage, k6 scrapes `/metrics` once per second. The report includes
offered and completed rates (completed rate uses the configured hold interval),
route p50/p95/p99, response shares, and per-route error counts,
error counts by HTTP status and AIHUB error code (`errorsByCode`, read from the
gateway's request completion log), transport errors that never reached the
gateway, p50/p95/p99 for accepted (2xx) responses alone so a fast refusal
cannot improve a percentile, injected stub failures, process RSS and heap,
event-loop lag, Postgres pool
waiting clients, downstream queue counts, and the corrected grading
`total_ms`, `admission_ms`, and `downstream_ms`. It also records Docker CPU and
memory samples for AIHUB and host CPU and memory observations. The p99 targets
are the operation deadlines in `src/catalog/operations/operation-catalog.ts`. For the
scheduled-job overlap run, the explicit thresholds are p99 within those
deadlines, app CPU and memory below 80% of their configured limits, host CPU
below 80%, host memory use below 80%, and zero Postgres pool waiting clients.
These are local benchmark operating thresholds that leave headroom; they do
not establish Production tenant capacity.

The report also includes admission and post-result completion p50/p95/p99 by
the observed `identity_mode` and `retry_budget` pair, plus the sample count for
each pair. Route and observed-path sample counts below the configured minimum
make the stage inconclusive. A run reports only the paths it exercised; use an
active identity configuration and keyed Writing requests to measure the signed
assertion and retry-budget paths.

At the highest mixed-grading rate that met all four p99 deadlines and delivered
its full offered load, the harness runs quota reconciliation and usage
reporting concurrently in the disposable stack while grading continues. This
exercises the highest-risk job pair. The Production host wrapper serializes different
scheduled jobs under its host-wide lock; `scripts/ops/host-jobs/host-scheduled-job.spec.sh`
checks that a competing job is logged as deferred while the lock is held. The
report records route-specific latency, errors, queue/resource peaks, restart
count, job outcomes, and the recovery stage after offered load drops. The runner
starts the jobs after k6 reports its first load iteration and fails the
contention check if either takes longer than 27 seconds, leaving a three-second
margin within the 30-second job-completion budget. Grading continues until the
sample minimum is reached. The seed provides at least one
refresh-token user per configured
maximum load VU plus the metrics scenario VU. The runner rejects settings above
512 load VUs, and k6 checks the full credential pool before sending requests.

The final stage runs a login burst intended to saturate the per-process Argon2
cap (defaults: 16 requests/s with a cap of two and `UV_THREADPOOL_SIZE=4`); it
fails unless the burst records an actual queue wait. An in-process
probe measures `dns.lookup('benchmark-support')` and RS256 `jose.jwtVerify`
every 100 ms during an idle window and the burst. The idle window starts only
after every downstream pool queue left by the preceding stages has drained
(the run fails if they are still queued after two minutes). It lasts five
seconds and extends in five-second steps, up to 30 seconds, until it has ten
samples of each probe. When the probe
observes Argon2 queue work, it runs one image through the production Writing
chart sanitizer and its serialized processing queue, tying the chart
verification to actual hash contention. The report records login
p50/p95/p99 and errors, probe p95s, the chart verification result, and peak
process RSS; the run fails if a probe sample is missing, chart verification
does not complete, or RSS exceeds ADR-0080's 614 MiB gate. The report includes
the probe source and a snapshot of its script. Override the Argon2 settings
with `BENCHMARK_ARGON2_MAX_CONCURRENCY`,
`BENCHMARK_ARGON2_THREADPOOL_SIZE`, and `BENCHMARK_ARGON2_BURST_RATE_RPS`.

Each JSON result is written to the ignored
`artifacts/capacity-benchmark/<run-id>/results.json`. A run that fails, or
whose Argon2 contention checks do not all pass, writes its completed stages and
the error to `partial-results.json` instead, so a late failure still leaves
evidence; it never counts as a repetition. The GitHub workflow also
writes `repetitions-summary.json` and `repetitions-summary.md` beside those run
directories. Keep the environment, commit, rate schedule, workload mix, and
host details with any baseline shared with issues #268, #273, #328, #398, or
#224 (#114 is closed and superseded). A result describes only this workload
and its recorded runner; it is not an exact capacity claim for the shared
2-vCPU Production host.

## Offender/victim isolation

`BENCHMARK_PROFILE=isolation bun run capacity:benchmark`, or the workflow's `isolation` profile, runs the ADR-0255 section 11 scenario on the same disposable stack. It never targets Production or Sandbox. It measures relative isolation on one runner and is never quoted as host capacity.

One victim Organization sends 3 requests per second in every stage, split evenly over Writing Task 2, Speaking JSON, and Speaking v2 Part grading. A stage has a 20-second warm-up, 120 seconds of contention, and 30 seconds of recovery. Only the offender changes between stages:

| Arm               | Offender during contention                                                      |
| ----------------- | ------------------------------------------------------------------------------- |
| `control`         | None.                                                                           |
| `same_operation`  | One Organization, three API keys, 12 requests per second, half of them slow.    |
| `tenant_slow`     | The same, all slow. The provider still answers the victim normally.             |
| `provider_slow`   | The same, all slow, and the victim's requests are slow too.                     |
| `aggregation_max` | Speaking v2 Part grading with 512 owned `response_ids`, the contract's maximum. |
| `jwks_max`        | Valid Signed User Assertions checked against an inline set of 16 keys.          |
| `assertion_abuse` | 50 assertions per second with a known key ID and a wrong signature.             |
| `login_storm`     | 16 password logins per second.                                                  |

A slow request takes 8 seconds in the stub instead of 2. The offender's rates exceed its allowance on purpose, so `max_concurrent=20` decides what it holds. Before each stage the runner restarts AIHUB and empties Redis, so an adaptive limit or a rate window cannot leak into the next stage. Three controls run at the start, middle, and end. The run stops after the first control when AIHUB accepts no request on one of the victim's routes.

Each stage in `isolation-results.json` records, for both Organizations, requests, goodput, accepted p50/p95/p99, refusals by HTTP status and error code, and mean and peak held concurrency. It also records fair-share queue depth, downstream pool queueing, Postgres pool wait, ownership-query and usage-insert latency from `pg_stat_statements`, async Speaking queue age, CPU time, RSS, heap, external memory, and event-loop delay. The event-loop and heap samples come from the application's own process-pressure sampler, so they compare directly with the `AIHUB_PROCESS_PRESSURE_*` settings. Refusals are also counted as each caller sees them, beside the number of dispatches that found the AI Service full, because a request refused before authentication is logged without its Organization.

These limits apply to the evidence:

- `429 CONCURRENCY_LIMIT` covers both the Organization's concurrency permit and its dispatch fair share. The report cannot split them; the fair-share queue depth shows when the second one was in play.
- The profile submits no asynchronous Speaking job, so its queue age only shows that nothing else queued one.
- `login_storm` measures a cost that ADR-0255 section 6 accepts. A breach there is recorded, not treated as a broken bound.

### Tolerance and verdicts

A victim route is `isolated` when its p95 stays within the recorded ratio of the median control p95 and its accepted share stays at or above the recorded minimum. Both must hold, because refusing the victim lowers its accepted p95. Fewer than 100 victim requests on a route makes the verdict `inconclusive`.

The tolerance comes from controls, before the validation run it judges:

1. Run the `isolation` profile. Every verdict is `uncalibrated`, and the summary prints the tolerance its controls support: the worst control p95 over the median of its own repetition, rounded up to 0.05 and never below 1.05, and the lowest control accepted share.
2. Commit that value as `isolation-tolerance.json` beside the benchmark's Compose file, with `calibratedFrom` naming the run.
3. Run the profile again. This is the validation run. Do not change the tolerance to fit its result.

A tolerance applies only to the victim workload it names. Changing the victim rate, the phase lengths, the stub latency, or the Redis delay makes verdicts `uncalibrated` again.

### Process pressure

#### Speaking v2 identifier maximum

[Run 51819798366](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51819798366) (`260a17317`, three runners) chose the maximum of 512 identifiers per list (#2420). One Organization sent Part grading at 12 requests per second with a growing `response_ids` list, beside a normal second Organization:

| Identifiers | Body    | Ownership read, mean (ms) | Ownership read, highest (ms) | Event loop p50 (ms) | CPU (s)   | Highest p95 ratio of the other Organization |
| ----------: | ------- | ------------------------- | ---------------------------: | ------------------- | --------- | ------------------------------------------: |
|          16 | 0.5 KiB | 0.07-0.10                 |                         0.61 | 21.4-21.5           | 23.5-29.7 |                                       1.005 |
|          64 | 2.1 KiB | 0.20-0.27                 |                         2.98 | 21.5-21.6           | 26.5-28.2 |                                       1.007 |
|         256 | 8.2 KiB | 1.30-1.61                 |                         5.97 | 21.4-21.6           | 22.9-29.4 |                                       1.006 |
|       1,024 | 33 KiB  | 1.56-1.97                 |                         6.74 | 21.6-21.7           | 24.4-32.9 |                                       1.008 |
|       4,096 | 132 KiB | 2.14-2.83                 |                        14.30 | 22.3-23.5           | 31.6-44.0 |                                       1.018 |
|       7,912 | 255 KiB | 2.80-3.71                 |                        27.21 | 25.5-28.9           | 44.2-57.1 |                                       1.038 |

Up to 1,024 identifiers the event loop stays where the controls have it (21.3 to 21.5 ms), and CPU time is 4% to 11% above 16 identifiers on the same runner. At 4,096 the event loop slows and CPU time is 34% to 55% higher. No request waited for a PostgreSQL connection at any size, the offender was held at its `max_concurrent` of 20, and the other Organization lost no request. A Test can send two lists, so 512 each keeps one request within 1,024.

Measure again when the ownership table, its query or Speaking admission changes, or before raising the maximum. A larger list needs a build with a higher `SPEAKING_V2_MAX_RESULT_IDS`; commit `260a17317` holds the workflow profile.

The workflow's `pressure` profile looks for the `AIHUB_PROCESS_PRESSURE_*` thresholds (#2424). It sends only the victim's traffic, judged against the same tolerance, while AIHUB itself runs short of a resource:

| Arm                                              | Shortage                                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `cpu_50`, `cpu_30`, `cpu_20`, `cpu_15`, `cpu_10` | The container's CPU limit drops from 1.5 to 0.5, 0.3, 0.2, 0.15, or 0.1 cores.    |
| `heap_60`, `heap_75`, `heap_85`                  | Live objects fill the V8 heap to that share of its limit before the stage starts. |

These arms run only by name, so the `isolation` profile does not include them.

`pressureCandidates` compares both signals between stages that broke the victim and stages that did not. It leaves out stages where a dispatch found the AI Service full, because that breaks the victim whatever the pressure is. Two event-loop samples over the threshold within 60 seconds, or one heap sample, start a refusal that lasts at least the 20-second hold window, so a threshold must sit above the highest sample of every isolated stage. It must also sit below the p95 of the breached stages, or the refusal would not stay active. A candidate exists only when `separates` is true.

[Run 51701602919](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51701602919) (2026-12-25, `58d9c580c`) supports entering at 200 ms event-loop delay and leaving below 120 ms. Isolated stages peaked at 107 ms, and every runner passed 400 ms at 0.2 cores, where the victim's p95 broke by 17% to 42%. The automatic check separated the signal on only one of three runners, because it uses the breached p95; the choice compares peaks, which is what the governor reacts to. Heap has no candidate: p95 held up to a ratio of 0.904. The evidence and its limits are in [#2423](https://github.com/AiHub-Ecosystem/aihub-be/issues/2423#issuecomment-8052962431).

`BENCHMARK_ISOLATION_ARMS`, `BENCHMARK_ISOLATION_CONTROLS`, `BENCHMARK_ISOLATION_MINIMUM_SAMPLES`, `BENCHMARK_ISOLATION_VICTIM_RATE_RPS`, `BENCHMARK_ISOLATION_{WARMUP,CONTENTION,RECOVERY}_SECONDS`, `BENCHMARK_ISOLATION_AGGREGATION_IDS`, and `BENCHMARK_STUB_LONG_LATENCY_MS` change the run.

## JWKS key-set cardinality

`bun run measure:jwks-key-set` is a separate, hermetic probe for the JWKS key-count bound (#2421, ADR-0255 section 8). It runs the real `UserAssertionVerifier` and the real jose crypto over key sets of 1, 2, 4, 8, and 16 keys and reports, per cardinality, verification p50/p95/p99 and process CPU per verification. A `selection-only` row uses a crypto stand-in that keeps the verifier's own work (header decode, key-count bound, candidate scan) so the linear-scan cost is visible apart from key import and signature verification.

It prints a `provenance` block with the commit, Bun version, platform, CPU model, core count, and sample count, so a result can be reproduced and compared. Set `PROBE_CARDINALITIES` and `PROBE_SAMPLES` to change the sweep. The bound is 16 keys because that is the largest set a supported rotation overlap needs; the probe exists to show what the verifier pays at that bound, and a run on a shared machine is relative evidence about the growth curve, never host capacity.

A recorded run on 2026-12-17 (commit `2cca4676e`, Bun 1.4.6, Windows x64, Intel i5-12450H, 12 logical cores, 200 samples per row) kept verification p50 between 0.15 and 0.22 ms and p95 at or below 0.30 ms from 1 through 16 keys with a valid RS256 assertion, while the selection-only rows stayed under 0.01 ms p50. The set size did not raise the verify cost in that range: the signature check dominates, and the scan is linear in a set the 16-key bound keeps short. That is a workstation run, so it is evidence about the shape of the curve, not a Production number; rerun it on the target host before quoting a latency there.

## When to rerun

The benchmark has no schedule. It is rerun by hand, with the `Capacity
benchmark` workflow's `full` profile, whenever one of the invalidation triggers
below fires. A scheduled run that nobody compares costs runner time and teaches
nothing. Each trigger names a recorded input of the baseline, so a fired
trigger is exactly the case where the recorded numbers stop describing the
code. Do not add a `schedule:` until #713 bounds every Docker, k6, and probe
child and always tears the stack down. Without that, an unattended hung run
burns the 300-minute job limit and leaves a stack on the runner.

Invalidation triggers:

- The runner image (`ubuntu-24.04`) or the pinned generator
  (`grafana/k6:0.54.0`) changes. Keep the benchmark pinned even where
  `ci.yml` uses `ubuntu-latest`; the pin keeps repetitions comparable.
- A Compose image changes: `postgres:16-alpine`, `redis:7.4.2-alpine`, or
  `node:22.23.2-bookworm-slim`.
- The AIHUB container limits change (1.5 CPU, 768 MiB), or ADR-0080's 614 MiB
  RSS gate changes.
- A declared constant changes: `BENCHMARK_REDIS_RTT_MS` (60),
  `BENCHMARK_STUB_LATENCY_MS` (2000), `BENCHMARK_MAX_VUS` (256), or the 1,000
  sample minimum.
- Code behind a measured ceiling changes: the downstream connection pool, the
  grading admission chain (rate limit, quota, concurrency, retry budget), or the
  Argon2 profile and its concurrency cap.
- The Production host topology changes. The first question of the review checklist in
  `docs/reliability-maturity.md` section D asks this against the topology in
  section C: host size, slot count, a new shared dependency, a pool or
  `connection_limit`, or a pooler.

Whoever lands the change that fires a trigger dispatches the run. They compare
its `repetitions-summary.md` with the baseline record in
[`capacity-baseline.md`](capacity-baseline.md) before the triggering issue
closes. Do not compare it with memory or an expired artifact; the workflow
keeps artifacts for 30 days. A new baseline replaces that record in the same
change, together with the commit and the triggers that were true at that
commit.

A rerun is a regression, and opens a follow-up issue, when any of these is
true:

- For any stage and grading route, the median p99 across three repetitions
  exceeds the recorded baseline's maximum p99 for that stage and route.
- A route that had enough samples in the baseline is now inconclusive.
- The highest passing mixed-grading rate drops, or the first observed ceiling
  changes.

The follow-up issue links the run and is posted to the baseline's consumers:
#268, #273, #328, and #398.
