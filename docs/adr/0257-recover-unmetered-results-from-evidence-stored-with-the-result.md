# ADR-0257: Recover Unmetered results from evidence stored with the result

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q13) for #510.
- Related issue: [#510](https://github.com/AiHub-Ecosystem/aihub-be/issues/510)
- Amends: [ADR-0061](0061-one-module-owns-the-metering-record-and-its-completion.md)
  — a recovery sweep becomes a second writer of the original Metering record,
  still inside the Metering module
- Builds on: [ADR-0019](0019-quota-reconciliation-from-durable-usage.md),
  [ADR-0092](0092-persist-dispatch-attempt-evidence.md),
  [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md),
  [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md),
  [ADR-0256](0256-store-a-returned-result-before-giving-it-up.md)

## Context

A result can be stored and served while its original Metering record is
missing. This document calls it an **Unmetered result**. It happens in three
ways:

- `MeteringService.finalize` writes `usage_records` within a 100 ms bound. An
  error or timeout is counted in `aihub_metering_write_failed_total` and
  logged, but the row is never retried. A slow database is enough to lose a
  billable row.
- The process can die between committing the result (idempotency `complete`
  or the Speaking job's `succeed`) and finalizing Metering. This happens on
  the synchronous Writing path, the Writing background path after a `504`,
  and the async Speaking worker.
- An async Speaking `succeed` can commit while the worker sees a rejection.
  The worker then exits before Metering, and the reservation sweep releases
  quota without writing usage.

Provider token usage and timing live only in `usage_records`, so nothing
durable remains to rebuild the row from. Reordering callbacks cannot close a
crash window between two separate durable writes. `usage_records.request_id`
is a primary key with a plain insert, so a repeated finalization fails and is
counted as a write failure.

## Decision

- **Evidence rides with the result.** The write that commits a result also
  stores that request's Metering evidence:
  - token usage, AI Service timing and models;
  - billing basis, including whether completion was foreground or
    `background_completion`.

  The evidence goes in one JSON column on `idempotency_records` and one on
  `speaking_grading_jobs`. Because it is the same statement, the evidence
  exists exactly when the result does. The normal finalization path is
  unchanged.

- **A recovery sweep writes missing original records.**
  - **Where it runs:** in the application, on a jittered timer every 5
    minutes. A Postgres advisory lock lets one slot run each tick.
  - **What it handles:** results committed longer ago than twice their
    operation's timeout plus one minute, which is past the background hard
    deadline. For each one with no original `usage_records` row, it writes the
    row from the stored evidence.
  - **Keys:** the original request ID, `<id>:background`, or the `job_id`.
  - **No new dispatch:** the sweep never calls an AI Service.
- **Billable only when the caller can read the result.**
  - A `completed` idempotency record or a `succeeded` job is recovered as
    billable, once.
  - A job the sweep already ended as `failed`, whose provider result arrived
    late, is recorded with `modelCalled = true` and its usage, and is not
    billable. The worker stores that evidence on the failed row.
- **Usage writes are idempotent.** The insert becomes
  `ON CONFLICT (request_id) DO NOTHING`. A conflict means the row exists and
  is not a write failure. Repeated sweeps and commits whose acknowledgement was
  lost therefore leave exactly one row.
- **The sweep does not touch Redis quota.** The quota reconciler (ADR-0019)
  corrects counters from `usage_records`, in the app every 5 minutes and
  nightly. Drift is bounded and observable. Since #918 a finalization claims a
  per-request spend set before incrementing, so repeated finalization cannot
  add a second unit; a failed usage insert releases the claim and the unit.
  No exactly-once guarantee across Postgres and Redis is claimed.
- **Recovered rows are marked** with a nullable `usage_records.recovered_at`.
  `billing_basis` keeps meaning why a row is billed.
- **No backfill of history.** Only results committed after the evidence
  column ships are recovered. Earlier gaps have no token usage to rebuild from
  and cannot be told apart from replays.
- **Unrecoverable cases are surfaced, not guessed.**
  - **The cases:**
    - the row belongs to a closed billing month (ADR-0097);
    - the write still fails after 1 hour;
    - an idempotency record has less than 1 hour left before expiry and still
      has no usage row.
  - **The signal:** a scrape-time gauge, `aihub_unmetered_results{reason}`,
    reports these cases. It alerts after 15 minutes above zero.
  - **The fix:** an operator runbook resolves them with a billing adjustment.
    The sweep never writes into a closed month.

Out of scope:

- Synchronous Speaking V2 has no stored result. Its gap, marking evidence
  settled before a failed write, belongs to #945.
- Alerting on `aihub_metering_write_failed_total` belongs to #646.

## Consequences

- A lost or slow usage write, or a crash after commit, no longer turns a
  delivered result into a free one. The original charge is recovered within
  minutes, with its token usage, and without a customer retry or poll.
- The happy path pays one extra JSON column write per stored result and no
  extra round trip.
- Quota can lag a recovered charge until the next reconciliation.
- A second writer of the original Metering record now exists. Both writers
  live in the Metering module, and the idempotent insert makes their race
  harmless.
- Unrecoverable cases stay durable and queryable through the gauge and the
  runbook. They are never silently treated as billed or absent.

## Amendment (2026-12-24, #2494): a subject under erasure is recovered without its actor

End-User erasure (ADR-0231 D7) sets `usage_records.actor_id` to `NULL`, but a
finished Speaking job keeps its evidence, with the actor, until the Speaking
provider step has a contract (#288). A row recovered from it would bring the
actor back.

- The sweep reads the erasure fence for each candidate that has an actor. When
  the subject is fenced, it writes the row without `actor_id`. Billing fields do
  not change.
- When the fence cannot be read, the candidate is left for the next tick.
