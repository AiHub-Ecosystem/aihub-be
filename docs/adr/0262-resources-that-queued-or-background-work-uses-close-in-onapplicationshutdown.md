# ADR-0262: Resources that queued or background work uses close in onApplicationShutdown

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q8) for #1985.
- Related issue: [#1985](https://github.com/AiHub-Ecosystem/aihub-be/issues/1985)
- Builds on: [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md),
  [ADR-0212](0212-renew-concurrency-permits-during-execution.md)

## Context

Nest shuts down in five phases: the adapter's `beforeClose` (the HTTP and
background drain), then every `onModuleDestroy`, `beforeApplicationShutdown`,
`dispose`, and finally every `onApplicationShutdown`. Within a phase, a module
runs before the modules it imports, and global modules run last.

The BullMQ Speaking grading worker closes in `onApplicationShutdown`.
`worker.close()` waits for the jobs it holds. The drain does not cover those
jobs, so they are still running during `onModuleDestroy`. In that phase three
providers close resources that a running job needs:

- `DownstreamCircuitBreakers` shuts every breaker down, so the next `fire()`
  rejects with `ESHUTDOWN`;
- `DownstreamHttpClient` closes its per-origin pools; and
- `RedisQuotaCounter` quits `REDIS_METERING_CLIENT`, so finalize's counter
  increment fails and the record becomes `quota_unverified`.

As a result, a routine deploy turns a graded call into a `failed` job and an
`outcome_unknown` dispatch attempt.

## Decision

- **Rule:** a provider whose resource a BullMQ job or tracked background work
  can use releases that resource in `onApplicationShutdown`, never in
  `onModuleDestroy`. Module order then closes it after the consumer, because
  Speaking imports Gateway and Metering. `DownstreamCircuitBreakers`,
  `DownstreamHttpClient` and `RedisQuotaCounter` move accordingly. The shared
  gateway Redis client and the Prisma pools already comply.
- **Proof:** a spec records the hook calls and asserts that these teardowns
  run after `BullmqSpeakingGradingJobConsumer` has closed. A child-process
  SIGTERM regression proves that a job holding a downstream call at shutdown
  ends with consistent job, dispatch-attempt and usage rows.
- **No `ESHUTDOWN` handling and no new error code.** With this order, a
  grading job cannot meet a shut-down breaker. A job cut off when the stop
  grace period ends (SIGKILL) keeps the existing path: the sweep ends it
  `DISPATCH_INTERRUPTED` with ADR-0159's billing semantics.
- **Budget:** `shutdown-budget.ts` names a grading-job term equal to the
  `speaking.v2.question-grading` timeout. Its spec fails if the drain plus that
  term, telemetry and the margin exceed `stop_grace_period`. The 630 s grace
  period is unchanged; today it covers the term only because the job timeout
  equals the longest HTTP timeout.
- **Permits:** a permit is released through the gateway client, which is
  still open at that point. If the final release fails during shutdown, the
  permit expires through the stale-lease window (ADR-0212). There is no extra
  retry.

## Alternatives considered

- **Register grading jobs as tracked background work.** Rejected here: the
  drain would also need to stop the worker claiming new jobs, which #1879
  owns. The hook move is independent of that and smaller.
- **Close the worker in `beforeApplicationShutdown`.** Rejected: that phase
  runs after `onModuleDestroy`, so the resources would already be closed.
- **Map `ESHUTDOWN` to not-dispatched.** Rejected: it would treat a
  self-inflicted failure as a downstream fact.

## Consequences

- A new provider that owns a connection, pool or breaker reached from a job
  must use `onApplicationShutdown`. The order spec catches a regression only
  for the providers it names.
- #1879, which stops claiming new jobs at shutdown start, shortens the wait
  but is not required for correctness.
