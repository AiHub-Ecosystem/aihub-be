# ADR-0256: Store a returned result before giving it up

- Status: Accepted; 4xx completion-write refusal amended by #2594
- Date: 2026-12-14
- Amended 2026-12-26 ([#2594](https://github.com/AiHub-Ecosystem/aihub-be/issues/2594)):
  a deliberate 4xx refusal from a completion write rolls back, releases the
  pending reservation, answers that 4xx (or releases in the background after the
  response deadline), and is not counted as an Unstored result. A completion
  write must therefore not throw a 4xx after paid AI work.
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q13) for #498.
- Related issue: [#498](https://github.com/AiHub-Ecosystem/aihub-be/issues/498)
- Amends: [ADR-0007](0007-postgres-idempotency-no-distributed-locks.md) — adds
  what happens when storing a returned result fails
- Builds on: [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md),
  [ADR-0118](0118-postgres-outage-answers-retryable-503.md)
- Conflict recorded: relies on the background hard deadline described in
  [ADR-0098](0098-ai-service-work-deadline.md), which is still Proposed. The
  deadline is already implemented (`backgroundHardDeadlineMs` in
  `src/modules/idempotency/application/idempotency-service.ts`). This ADR
  depends on that implemented behaviour, not on ADR-0098's approval.

## Context

For a keyed request, `IdempotencyService` stores the AI Service result with
one completion write after the work returns. If that write fails, the row is
marked `failed` and the result is discarded. The caller gets
`503 DATABASE_UNAVAILABLE` or `500 INTERNAL_ERROR`, and the Metering record
says `modelCalled = false` and `billable_requests = 0`. A `failed` row with the
same fingerprint can be reclaimed, so the caller's retry runs the AI Service
again. The provider ran twice, and AIHUB paid twice and billed once. A local
fault-injection run on 2026-10-14 reproduced this with 10 requests.

Three more gaps sit on the same path:

- The completion write runs after the response-deadline race, so it can hold
  a request past its deadline by up to the 5 s client query timeout.
- When `markFailed` also fails, the error is swallowed. The row stays
  `pending` and nothing records why.
- In the background path after a `504`, a failed completion write leaves no
  billing and no evidence.

This applies to every operation with required idempotency: today, the eight
Writing operations in the Operation Catalog.

## Decision

- **Retry the completion write, bounded by time.** A failed completion write
  is retried with short, capped backoff while the request still has time.
  Each attempt stays inside the request-path `statement_timeout`. The
  retained result is reused for every attempt, and the AI Service is never
  called again.
- **Retry only transient storage errors.** These are errors that map to
  `DATABASE_UNAVAILABLE`. When `COMPLETE_SQL` updates zero rows, AIHUB reads
  the row back:
  - if it is `completed` with this request's `request_id`, an earlier attempt
    committed, so the request succeeds;
  - otherwise the key belongs to another request, and AIHUB stops.
- **A write still running at the response deadline moves to the background.**
  The caller gets the same `504` as a work timeout. AIHUB keeps storing in the
  background until the existing hard deadline. If it stores the result, the
  request is billed once as `background_completion` (ADR-0097), and a same-key
  replay returns it.
- **No in-memory holding area.** Results are not kept in process memory for a
  later retry. Such a store would be lost on restart and on blue-green
  cutover, would add memory pressure, and would need its own expiry and tenant
  rules.
- **An Unstored result is never billable.** When retries run out, the
  behaviour is the same as today: the row is marked `failed`, and the caller
  gets the ADR-0118 error, so the caller's retry runs the work again. AIHUB
  absorbs that cost. The Metering record says `modelCalled = true`, carries
  any token usage the result reported, and keeps `outcome = internal_error`
  with `billable_requests = 0`.
- **Every Unstored result is counted.** A counter labelled by reason
  distinguishes these cases:
  - retries exhausted in the foreground;
  - retries exhausted in the background;
  - `markFailed` also failed, leaving the row `pending`. Unlike a row orphaned
    by a dead process, this is an outage to investigate.

  Each case logs a fixed message with no result body and no idempotency key.
  The duplicate `markFailed` in `releaseAfterFailure` is removed.

- **A 4xx refusal from a completion write releases its reservation.** A
  deliberate 4xx client error thrown inside a completion write (such as an
  in-transaction limit or a deleted resource under lock) is not retried,
  rolls back the transaction, deletes the pending idempotency reservation
  instead of marking it `failed`, answers that 4xx in the foreground (or
  releases the reservation if the refusal lands after the response deadline),
  and is not counted or logged as an Unstored result. A completion write must
  therefore not throw a 4xx after paid AI work.

## Consequences

- A short Postgres hiccup after a successful grading no longer costs a second
  provider run. A longer outage still can, but the cost is now visible in
  `usage_records` and on `/metrics` rather than silent.
- Completion storage no longer extends a foreground request past its response
  deadline.
- A caller whose completion write overran sees a `504` and can replay with
  the same key, the same contract as a slow grading.
- The retry is process-local. A process that dies during it leaves a
  `pending` row, which #317 handles.
- The AI Service cannot recognise a repeated request, because AIHUB does not
  forward the `Idempotency-Key` downstream. That remains an accepted limit; a
  future provider contract could remove the remaining double run.
