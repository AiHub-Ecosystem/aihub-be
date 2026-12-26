# ADR-0159: The async Speaking grading job lives on `/v2`, runs on BullMQ, and never re-dispatches

- Status: Accepted — approved by AIHUB owner @lengocanh2005it in [#1718](https://github.com/AiHub-Ecosystem/aihub-be/issues/1718) on 2026-11-08; decision 5 amended by [ADR-0208](0208-speaking-result-ownership-erasure-and-job-completion.md).
- Amends: [ADR-0014](0014-ai-speaking-d2-contract-boundary.md) (the planned `POST /v1/speaking/grade`), [ADR-0074](0074-transactional-email-outbox.md) (Redis is not used as a queue), [ADR-0129](0129-public-route-and-response-convention.md) (a graded operation ends in `/grade`)
- Related: [ADR-0057](0057-graded-request-order-is-a-declared-contract.md), [ADR-0070](0070-speaking-audio-upload-intent-and-retention.md), [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md), [#1051](https://github.com/AiHub-Ecosystem/aihub-be/issues/1051), [#1752](https://github.com/AiHub-Ecosystem/aihub-be/issues/1752)
- Amended 2026-11-23: Speaking v2 provider timeouts and post-dispatch recovery threshold follow the provider's updated 2026-11-21 guide.
- Amended 2026-11-24: a succeeded job the meter has already counted stops counting as a reservation, so one request is never both live usage and an outstanding reservation (#1950).
- Amended 2026-11-28: clarify the Audio asset retention check and protect jobs already marked as dispatched ([#2050](https://github.com/AiHub-Ecosystem/aihub-be/issues/2050)).
- Amended 2026-11-30: [#1510](https://github.com/AiHub-Ecosystem/aihub-be/issues/1510) implements atomic result-ownership persistence and the Speaking-local erasure step. Parent erasure orchestration remains with #288 / #407.
- Amended by: [ADR-0211](0211-concurrency-permit-ownership.md) for per-claim concurrency accounting and permit release ownership in overlapping Speaking worker claims.
- Clarified 2026-12-03 for #2110. Queued Sandbox jobs use the dispatch month's allowance under ADR-0095.
- Amended 2026-12-04 for #2142: see the fair-claiming and admission-bounds amendment below. #2271 delivers the metrics; #2272 the admission bound; #2273 the fair claim.
- Amended 2026-12-04 for #2272: see the admission-semantics amendment below, approved in the owner's local design discussion (Q1–Q10). The submission implementation follows this amendment; deployment remains a separate action.
- Amended 2026-12-04 for #1950: serialize monthly quota admission with successful Production job metering settlement on the Organization advisory lock; see the amendment below.
- Amended 2026-12-26 for [#2583](https://github.com/AiHub-Ecosystem/aihub-be/issues/2583): the dispatch mark is written once the job holds an AI Service slot, and a refusal before the mark returns the job to its queue. See the amendment to decisions 5 and 6 below.

## Amended 2026-12-04 — issue #2142: fair claiming and admission bounds

The owner decision on [#2142](https://github.com/AiHub-Ecosystem/aihub-be/issues/2142) amends original decisions 3 and 5:

1. **Fair claim from Postgres.** BullMQ messages become wake-ups rather than naming the job to claim. Keep one message per `queued` job and retain the 60-second sweep re-enqueue.
2. **Fairness rule.** In each Environment, serve the Organization with the fewest `running` jobs first, then its oldest `created_at`. Skip Organizations at `max_concurrent`. Use `FOR UPDATE SKIP LOCKED` and the conditional `queued` → `running` update. Plan weights remain with #1272.
3. **Per-Organization admission bound.** Configure a constant per Environment, initially `2 × floor(900 s / p95 job duration)`. Reset it from the measured p95 after two weeks of these metrics.
4. **Environment-wide admission bound.** Limit queued plus running jobs to `4 × floor(900 s / p95)` across all Organizations in that Environment. Every Organization receives the same refusal above the bound.
5. **Refusal contract.** Return `429 RATE_LIMITED` with `Retry-After` clamped to 30–120 seconds, checked before quota is reserved. A refused submission reserves no quota or Sandbox dispatch and creates no job; no new error code is introduced.
6. **Shared concurrency permit.** The permit remains shared between synchronous grading and jobs. Fairness between jobs is enforced by the claim.
7. **Metric Organization classes.** Sandbox Environment is `sandbox`; in production, a non-null `organizations.created_by_user_account_id` is `self_serve` and null is `provisioned`.

Delivery is split into three rollback-safe releases: #2271 adds the metrics and this amendment, #2272 adds the admission bound, and #2273 adds fair claiming from Postgres.

## Amended 2026-12-04 — issue #2272: admission semantics

The owner accepted Q1–Q10 in the local #2272 design discussion. These decisions
refine the #2142 amendment; recording them does not enable admission bounds.

**Acceptance and expiry.** A `202` confirms durable acceptance, without a
guarantee of successful completion or completion within 15 minutes. Queue
expiry applies while a job remains `queued`; it does not impose a 15-minute
completion deadline on a running job. The admission bounds reduce expiry
risk by limiting the Speaking job backlog (`queued` plus `running`). A
terminal job no longer occupies backlog capacity even if its quota reservation
awaits metering. Synchronous grading still shares dispatch concurrency, so
job counts and a p95 duration cannot guarantee completion times.

**Concurrent submissions and compensation.** Preserve
[ADR-0200](0200-speaking-admission-precedes-the-serialization-transaction.md):
check backlog before reserving Sandbox dispatch, then re-check both bounds
atomically with job insertion across application processes. No submit
transaction or advisory lock spans Graded admission. When concurrent
submissions compete for the last place, only one may insert; a late backlog
loser returns `429 RATE_LIMITED` and compensates any Sandbox reservation it
already acquired. No job or job quota reservation commits for that loser.
This qualifies the earlier refusal contract: an early backlog refusal reserves
no Sandbox dispatch; a late refusal leaves none after successful compensation,
but may have held one temporarily. A crash or failed compensation can leave
an orphan reservation. Reclamation remains with
[#851](https://github.com/AiHub-Ecosystem/aihub-be/issues/851), which is still
pending; #2272 does not claim to close that failure window. Holding a submit
transaction open over admission or introducing a separate durable capacity
reservation was rejected for this change.

**Initial calibration.** Until measured p95 duration is available, use an
explicit 300-second assumption based on the question-grading timeout. It is
not a measured p95. The initial per-Organization bound is 6 and the initial
Environment-wide bound is 12 in both Production and Sandbox. Keep the bounds
as runtime configuration constants; submission does not query Prometheus.
After two weeks of available duration data, review each Environment separately
and manually set its bounds from the measured p95 using the #2142 formulas.
Each Environment also has a configured duration estimate, initially 300
seconds, for retry advice. Update both bounds and that estimate together
during calibration; the count bounds do not uniquely determine the duration.

**Retry advice.** Estimate the remaining duration of the Organization's
oldest running job, round up to whole seconds, and clamp `Retry-After` to
30–120 seconds. Use 120 seconds when that Organization has no running job,
including when other Organizations fill the Environment-wide bound. An
estimate already exhausted uses the 30-second floor. The header advises when
to retry; it does not reserve a future place or guarantee acceptance.

**Unavailable backlog.** A new submission must verify the backlog bounds.
An unreadable count returns retryable `503 DATABASE_UNAVAILABLE` and creates
no new job; it is never treated as zero or reported as exhausted capacity.
Only a verified full bound returns the backlog `429`. Replaying an already accepted job
retains the existing idempotency contract and admission checks without
requiring new backlog capacity.

**Refusal precedence.** A verified early backlog refusal still applies the
API key's rate limit and Organization retry budget, without monthly quota
admission or a Sandbox reservation. An exhausted rate limit or retry budget
keeps its existing refusal and retry hint. If both pass, the backlog refusal
takes precedence over exhausted monthly quota. The 30–120-second clamp is
specific to backlog refusals. A submission with backlog capacity runs the
full Graded admission step once; an early backlog loser runs only the repeat
admission path once. A late loser does not repeat admission or refund rate
limit and retry-budget entries, as ADR-0200 already specifies.

**Lowering bounds and recovery.** Lowering a bound does not cancel accepted
jobs or release their quota reservations. Refuse new work while the applicable
backlog count is at or above the configured bound; a new job would exceed it.
Count jobs still recorded as `queued` or `running`, including queued jobs past
their expiry until claim or sweep settles them. Submit does not expire jobs
or release their reservations as a side effect of counting. Existing worker
and sweep recovery remains responsible for those state changes.

**Release overlap.** Full enforcement begins only when every process serving
new submissions runs the bounded-admission implementation with consistent
configuration. An older writer does not participate in the new checks or
serialization, so mixed-version overlap cannot guarantee either bound.
Rollback to the older release also removes that guarantee. Keep accepted
jobs processable and do not add a database constraint that prevents the older
release from inserting merely to enforce the bound during overlap. This
records rollout conditions, not authorization to deploy.

## Amended 2026-12-04 — issue #1950: serialize quota admission and settlement

The 2026-11-25 audit found a false-refusal window after Metering increments the Redis quota counter but before its usage row commits. Admission and settlement now serialize on `SPEAKING_GRADING_QUOTA_LOCK_SQL`, keyed by Organization.

Graded Lua admission receives the full monthly quota without subtracting in-flight jobs. Under the Organization lock, Speaking reads the current monthly counter and adds the active in-flight reservations; it admits only when that total is below the quota. A refusal keeps the existing `QUOTA_EXCEEDED` response and compensates admission spends through the existing release path. The application policy owns this decision; the repository supplies the counter and reservation counts.

After a quota-tracked Production job succeeds, Speaking opens the Organization transaction, takes the same lock, clears that job's active reservation, and then runs Metering finalization before commit. Releasing first means a release that fails rolls back before the counter can move, so a successful increment never coexists with an active reservation; that is the window AC4 names. This uses `onRecordResolved`, reported after the quota mutation and independent of the usage write (#646): when Metering does not confirm the counter (`quota_unverified`, or no status because its handoff was lost), the same transaction restores the reservation for the existing two-minute sweep. A `quota_unverified` usage row already counts as durable usage, so the restored flag does not add to the in-flight count. Sandbox jobs, quota-untracked jobs, and failure paths keep their prior settlement behavior, and Metering's finalization behavior is unchanged.

Settlement holds one PostgreSQL connection and the Organization lock while Metering writes on another connection. This is the accepted trade-off; the runtime pool has 44–75 connections. Because the release commits with the same transaction, later admission observes the charge once whenever Metering confirms the counter. The remaining window is a usage write that never lands while its Redis increment did: the transaction restores the reservation, admission sees both until the sweep releases it, and closing it needs Metering to write its usage row before the increment, which is a separate change to shared finalization.

## Context

ADR-0014 and the request-lifecycle spec (`02-request-lifecycle.md`) planned an async `POST /v1/speaking/grade` backed by a Postgres `jobs` table and a BullMQ execution queue. Both predate ADR-0138, which moved Speaking to the provider's v2.4 contract on public `/v2`; ADR-0127 retires `/v1` after its sunset window. A job added on `/v1` would call a provider contract that is being replaced and die with `/v1`.

ADR-0074 chose Postgres polling for the email outbox and said Redis is not used as a queue because it is ephemeral protection/cache state. ADR-0129 requires a graded operation to end in `/grade`. The Speaking AI Service has no idempotency key: a second call grades and bills again and may return a second `response_id`.

## Decision

1. **Placement.** The job serves question grading on `/v2` only: `POST /v2/ielts/speaking/grading-jobs` answers `202 { data: { job_id, status: "queued" } }`, and `GET /v2/ielts/speaking/grading-jobs/{job_id}` answers `200` with `status` (`queued`, `running`, `succeeded`, `failed`), `result` (the Speaking v2 question result, with `response_id`), or `error` (`{ code, message, retryable }`). The worker calls the provider's v2 question grading. No `/v1` route is added; ADR-0014's `/v1/speaking/grade` is withdrawn. Part and test aggregation stay synchronous.
2. **Route naming.** Creating a job is a create on the `grading-jobs` collection, not a graded call, so it does not end in `/grade`. ADR-0129's `/grade` rule binds synchronous graded calls; this record is the decision that names the collection.
3. **Queue.** The job record in Postgres is the source of truth. BullMQ is the execution queue only, carrying the `job_id` and nothing else. This is a scoped exception to ADR-0074: no job state lives only in Redis, so losing Redis loses the wake-up signal, never an accepted job. Production and Sandbox use separate queues.
4. **Submit.** Submit runs Graded admission in ADR-0057 order; a refusal creates no job. The monthly quota check counts the Organization's queued and running job reservations, plus succeeded jobs whose meter has not counted them yet, on top of recorded usage. Active reservations count whatever month the job was created in, because a job is metered in the month it dispatches, and admission serializes per Organization rather than per month so submissions on either side of a month boundary see each other. Synchronous graded admission subtracts the same reservations from the monthly quota: Gateway owns a registry of reservation sources, Speaking registers its job store at startup, and an unreadable count admits the request as quota-unverified, as a lost quota counter does. Sandbox reserves one dispatch keyed by the `job_id`. The Audio asset must match the caller's Organization, End-User ID, and Environment and be inside its retention deadline, else `NOT_FOUND`. An optional `Idempotency-Key` replays the original `202`. Submit commits the record as `queued`, then enqueues with BullMQ's job ID set to the `job_id`; a failed enqueue still answers `202`.
5. **Worker.** The worker claims a job with one conditional update from `queued` to `running` under a bounded lease; a claim that changes no row is dropped, so a duplicate delivery never grades twice. It acquires the Organization's Concurrency permit (delaying the job without one), re-checks the asset's retention, records that dispatch started, calls the AI Service, then persists the result, records the `response_id` in the Speaking v2 result-ownership store, and meters through the shared finalizer in the month of dispatch.
6. **Recovery.** Before the dispatch mark, a crash returns the job to `queued`. After it, the job ends `failed` with the retryable `DISPATCH_INTERRUPTED` and is never re-dispatched. BullMQ runs one attempt with no stalled-job re-runs and removes jobs on completion and failure, so every retry is decided from Postgres and a re-enqueue under the same job ID is accepted. One sweep every 30 seconds re-enqueues jobs `queued` over 60 seconds, returns expired pre-dispatch leases to `queued`, ends stale dispatched jobs as `DISPATCH_INTERRUPTED`, ends jobs `queued` over 15 minutes as `JOB_EXPIRED` (releasing any Sandbox reservation), releases the quota reservation of a `succeeded` job whose metering handoff did not release it within 2 minutes, and deletes jobs older than 30 days. Each step is a conditional statement, so two deployment slots may run it at once.
7. **Placement of the worker.** The worker and sweep run inside the application process.

**Amended 2026-11-23 (provider v2.4 timing).** The provider's updated guide
recommends a 300-second client timeout for question grading and 120 seconds for
Part/Test aggregation. The question provider deadline is 180 seconds after up
to 100 seconds in queue; the aggregation deadline is 90 seconds. AIHUB sets
these operation budgets to 300 and 120 seconds respectively. A dispatched job
is marked `DISPATCH_INTERRUPTED` after six minutes, allowing the 300-second
dispatch deadline plus a 60-second persistence/finalization margin. The
two-minute claim lease remains for work that has not reached the dispatch mark.

### Sandbox reservation across UTC month rollover

Submit reserves in its current UTC month. Before sending, Gateway reuses the
same `job_id` reservation if it belongs to the dispatch month. An earlier
month's reservation must pass the dispatch month's effective Organization
allowance and shared ceiling under the month admission lock. Admission moves
that row into the dispatch month in the same transaction, so the job holds
exactly one unit and releases its hold on the submit month. Same-month reuse
takes no additional unit. A UTC month change observed while admission waits
or reads restarts the transaction under the new month's lock. Trial key lifetime counts include the existing unit
once when a renewed trial moves it into a newly approved month.

A rollover refusal releases the old unused unit in the admission transaction.
This includes a zero override, exhausted allowance, missing policy, and an
unavailable trial. A
missing policy is reported as an internal error after the release commits.
The worker fails the unmarked job without a provider call or model usage. A
crash after this release cannot revive the reservation by replaying its job ID.
If the admission transaction fails, its move or release rolls back. Existing
pre-mark lease recovery can then revalidate the held reservation on retry.
After a committed move and a pre-mark crash, recovery reuses the moved row.
The worker's conditional dispatch mark remains the authority for sending.
After that mark, recovery keeps the unit consumed and ends an interrupted job
without automatic redispatch, as required by ADR-0095 and decision 6 above.

**Amended 2026-11-28 (Audio asset retention).** The worker checks retention
before reading the Audio asset. After a successful read, it takes a fresh
timestamp immediately before attempting to record `dispatch_started_at`. It
uses that timestamp both to check retention and to write the dispatch mark.
At or after the deadline, the worker attempts a pre-dispatch failure with
`AUDIO_ASSET_EXPIRED` and exits without marking dispatch, calling the AI
Service, or generating billable usage. If the timestamp is before the
deadline, the worker can call the AI Service once the mark succeeds, even if
PostgreSQL finishes the write after the deadline.

A worker can record a pre-dispatch failure only while `dispatch_started_at`
is unset. It releases the Sandbox dispatch reservation only if its failure
update succeeds. This protects a job already marked by another worker after
lease recovery.

**Amended 2026-12-26 (refusals before the mark, #2583).** The mark was written
before the job waited for an AI Service slot, so a job refused for a slot looked
dispatched and ended `failed`. The worker now writes the mark while it holds the
slot, immediately before the request leaves. A mark that fails sends nothing and
frees the slot.

AIHUB returns an unmarked job to `queued`, with a wake-up after five seconds,
when it refuses the call for a reason that passes: the operation is suspended,
its circuit breaker is open, no slot freed in time, the Organization is over its
fair share, or the process is overloaded. No usage is recorded. The 15-minute
queue expiry still bounds the wait, so during a long outage a job ends
`JOB_EXPIRED` instead of failing at once with `AI_SERVICE_UNAVAILABLE`. A job is
still never sent again after the mark, and a connection failure comes after it.

**Amended 2026-11-30 (result-ownership erasure).**
The previous worker wrote ownership before attempting to settle the job;
erasing the job during dispatch could therefore leave ownership behind. The
Worker decision now commits the result and its response and optional Part
ownership atomically with the conditional `running` to `succeeded` transition.
A missing or no-longer-running job creates no ownership. Separate writes in
either order leave a race window; a preliminary existence check does not close
it. Erasing a job does not waive metering for work already dispatched or permit
re-dispatch.

The parent erasure workflow in [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288)
and [#407](https://github.com/AiHub-Ecosystem/aihub-be/issues/407) owns temporarily
blocking new work for the Organization and exact End-User ID, waiting for
accepted synchronous work to finish, and deleting jobs before deleting
ownership. If settlement wins, the later erasure removes its ownership; if job
erasure wins, the worker cannot recreate it. The local ownership step deletes
all result kinds and environments for that subject in its connected runtime
database; the parent invokes it in every relevant runtime database and owns
authorization, retry/resume, and completion reporting. Completion is not a
permanent ban: later grading may create new ownership.

Deleting AIHUB ownership is not provider-side result erasure, whose procedure
and completion guarantees remain with [#72](https://github.com/AiHub-Ecosystem/aihub-be/issues/72)
and #288. Ownership has no age-based prune while provider-held results do not
expire automatically, as the provider confirmed on 2026-11-02 in
[the v2.4 contract](../contracts/ai-services/ai-speaking-grading-v2.4.md).
A future finite provider retention window needs a separate decision.

## Consequences

- The request-lifecycle spec's `POST /v1/speaking/grade`, `GET /v1/jobs/{job_id}`, and separate reconciler are superseded by this record; the Postgres-is-source-of-truth rule it states still holds.
- AIHUB now has two queue mechanisms: Postgres polling for email and BullMQ for Speaking jobs. A future queue needs its own choice rather than inheriting either.
- The runtime Redis role needs permissions for the queue's keys and scripts before the release that enables the worker. That is a release step on the production host, separate from merging the implementation.
- A job interrupted after dispatch costs the integrator one resubmit and may already have been billed by the provider; that is the price of never grading twice.
- Running the worker in-process ties grading throughput to the API's process. Moving it to its own process is the upgrade when worker load measurably affects API latency.
- Multi-step pipelines (batch grading with webhooks, async full tests) are evaluated separately in #1051 and #1752.

## Considered options

- **Graphile Worker** (Postgres-only, transactional `add_job`): removes the dual write and the ADR-0074 exception, but the open-source version leaves a crashed worker's job locked for up to four hours and has a smaller user base. Rejected by owner preference for BullMQ's maturity.
- **pg-boss** (Postgres-only, with heartbeats): a middle option; rejected for the same reason.
- **Postgres `SKIP LOCKED` with a lease, as in the email outbox:** no new dependency, but a second hand-rolled queue.
- **Temporal or DBOS durable workflows:** the job has one dispatch step, so their checkpointing buys little now; deferred to #1051 and #1752.
- **A new `/v1/speaking/grade` on the provider's v1 contract:** rejected because it would be retired with `/v1`.
- **`Prefer: respond-async` on the synchronous path, or `.../questions/async/grade`:** rejected for giving one route two response shapes, or for an awkward path that only satisfies the letter of ADR-0129.
- **At-least-once re-dispatch:** rejected because the provider has no idempotency key, so a retry could grade and bill twice.
