# Critical business invariants

A bounded, prioritized register of AIHUB's highest-impact business invariants
and the evidence that they hold (#990). It covers customer-impacting outcomes
only: tenant and role authority, identity and membership lifecycle, usage and
quota, billing, retry and duplicate effects, durable delivery, customer data
and object lifecycle, and deployment durability. It is not a catalogue of input
validation or internal code rules.

Each entry records the invariant in business language, its source of truth, the
layer that enforces it, its concurrency and failure behavior, the evidence
supporting the claim, and how divergence would be detected. Existing issues are
linked as owners; this file does not restate their acceptance criteria.

## How to read an entry

**Status** is one of:

- **Verified** - executable evidence exists and covers the claim.
- **Implemented, evidence incomplete** - the code enforces it, but the cited
  evidence does not yet cover the whole claim.
- **Tracked gap** - an open issue owns missing enforcement or evidence. An open
  issue is not evidence that the behavior works.
- **Open decision** - a product or policy choice has not been made.

**Evidence level** distinguishes what was actually executed:

- **Executed** - a passing spec or database-lane proof runs the real behavior.
- **Source-traced** - the enforcement was read in source, not run.
- **Tracker only** - the claim rests on an issue or ADR text.

Priority means the consequence if the invariant silently fails, not the effort
to fix it: **P1** loses data, bills wrongly, or grants authority; **P2**
degrades recovery or operability; **P3** is evidence hygiene.

## Maintenance

Update this file in the same change that alters an invariant's enforcement or
its evidence. When a gap closes, change its status and link the commit or
issue. When a new invariant becomes customer-impacting, add one entry and keep
it short. Do not copy an issue's acceptance criteria here; link it.

---

## Tenant authority and authorization

### I-01 API-key authentication binds one key to one Organization with its scopes

- **Invariant**: A request authenticated by `X-API-Key` acts for the
  Organization that owns the key, with only the scopes and entitlements the key
  carries.
- **Source of truth**: PostgreSQL API-key records; only the SHA-256 hash is
  stored.
- **Enforced by**: the Identity API-key guard and the catalog scope check in
  the graded chain.
- **Concurrency / failure**: A revoked or expired key is refused on the next
  request; an unreadable identity store never authorizes.
- **Evidence**: unit and HTTP specs of the guard and scope enforcement.
  Executed.
- **Detection**: rejected-request metrics by reason; API-key inventory reads.
- **Status**: **Verified** for authentication. Row-level security as a database
  backstop is still being adopted: only one migration enables it, and
  [#80](https://github.com/AiHub-Ecosystem/aihub-be/issues/80),
  [#789](https://github.com/AiHub-Ecosystem/aihub-be/issues/789),
  [#790](https://github.com/AiHub-Ecosystem/aihub-be/issues/790),
  [#791](https://github.com/AiHub-Ecosystem/aihub-be/issues/791),
  [#792](https://github.com/AiHub-Ecosystem/aihub-be/issues/792) and
  [#1966](https://github.com/AiHub-Ecosystem/aihub-be/issues/1966) own the rest.
  (**Tracked gap**, P1.)

### I-02 The graded chain keeps its declared order

- **Invariant**: A graded request is admitted in the declared order:
  suspension, authentication, End-User identity, rate limit, retry budget,
  quota, then one concurrency permit. The order decides which refusal a caller
  sees, so it is public behavior.
- **Source of truth**: the Operation Catalog and the admission decision.
- **Enforced by**: `AdmissionGatePort` in the Gateway application layer.
- **Concurrency / failure**: A refusal at any stage releases nothing it did
  not take; suspension is checked before any quota reservation, and again
  before an outbound send.
- **Evidence**: the real HTTP chain test over the composed application.
  Executed.
- **Detection**: rejected-request metrics by stage.
- **Status**: **Verified**. (ADR-0057, ADR-0221.)

### I-03 A suspended operation stops model calls but keeps stored results readable

- **Invariant**: Suspending one model operation refuses new synchronous work
  and queued sends with a retryable `503`, while an already stored result stays
  readable in its replay window.
- **Source of truth**: the suspension state in the Production control plane.
- **Enforced by**: the suspension check in the graded gate and in the guarded
  dispatcher, before an outbound send.
- **Concurrency / failure**: A missing or failed read refuses; an absent row
  means enabled; no cache or replica fallback.
- **Evidence**: unit specs of the gate rule and the dispatcher.
  Executed.
- **Detection**: suspension-refusal counter by operation and environment.
- **Status**: **Verified** for the check points. Draining in-flight sends is
  owned by [#399](https://github.com/AiHub-Ecosystem/aihub-be/issues/399)'s
  remaining work as recorded in ADR-0221.

### I-04 A Bearer caller is an active account whose token was not revoked

- **Invariant**: A user-facing request proceeds only for an active AIHUB User
  Account and a User Access JWT that has not been individually revoked.
- **Source of truth**: PostgreSQL account status and token-revocation records.
- **Enforced by**: `UserAccessJwtGuard` and the revocation check.
- **Concurrency / failure**: An inactive or missing account and a revoked token
  fail closed; a database failure is a retryable `503`.
- **Evidence**: guard specs; the real HTTP chain test. Executed.
- **Detection**: authentication rejection metrics.
- **Status**: **Verified**. The first request on a guard instance that confirms
  revocation spends one Bearer unit; repeated requests while that positive result
  remains cached return `401` before another spend or authoritative read. Cache
  misses preserve ADR-0229's spend-before-read order. Concurrent first misses may
  still race before the positive result is stored
  ([#2298](https://github.com/AiHub-Ecosystem/aihub-be/issues/2298), amended by
  ADR-0229).

## Identity, membership and account lifecycle

### I-5 An Organization always keeps at least one owner

- **Invariant**: No membership mutation may leave an Organization with no
  active owner. Removal or demotion of the last owner is refused; ownership
  transfer is one atomic command.
- **Source of truth**: membership rows in PostgreSQL.
- **Enforced by**: the membership mutation transaction, which locks the
  Organization and the relevant membership rows and evaluates the rule there.
- **Concurrency / failure**: Two concurrent demotions serialize; one observes
  the other's committed result.
- **Evidence**: source and unit specs. Source-traced; the real interleaving
  proof is [#2097](https://github.com/AiHub-Ecosystem/aihub-be/issues/2097).
- **Detection**: no separate runtime detector; the `409` conflict is the
  observable refusal.
- **Status**: **Implemented, evidence incomplete** (P1). (ADR-0029.)

### I-6 Every control-plane mutation commits with its audit event

- **Invariant**: A membership, invitation, API-key, Organization, or First Owner
  mutation that changes durable state either commits together with its
  Organization Audit Event or does not commit at all.
- **Source of truth**: the same PostgreSQL transaction.
- **Enforced by**: the mutation transaction; a failed audit write fails the
  mutation.
- **Concurrency / failure**: Denied attempts against a real target are recorded
  separately, and a failed denial record never replaces the original denial.
- **Evidence**: source and specs. Executed for the shared path.
- **Detection**: the audit read surface itself; no independent reconciliation.
- **Status**: **Verified** for the commit-together rule (ADR-0035). The
  invitation-revocation role rule still appears in more than one place
  ([#175](https://github.com/AiHub-Ecosystem/aihub-be/issues/175), P2).

### I-7 One open invitation per Organization and email, accepted only by that email

- **Invariant**: At most one unconsumed invitation exists per Organization and
  normalized email; acceptance is the only path that turns an invitation into a
  membership, and it requires the accepting account's email to match.
- **Source of truth**: invitation rows plus the accepting account's identity.
- **Enforced by**: the invitation repository constraints and the acceptance
  transaction.
- **Concurrency / failure**: Resend supersedes the earlier token; replay or
  revocation is refused without consuming a still-valid token.
- **Evidence**: unit and HTTP specs. Executed.
- **Detection**: open-invitation listing; no separate reconciliation.
- **Status**: **Implemented**. Gaps are owned by
  [#1040](https://github.com/AiHub-Ecosystem/aihub-be/issues/1040) and
  [#1240](https://github.com/AiHub-Ecosystem/aihub-be/issues/1240) (**Tracked
  gap**, P2).

### I-8 Account closure and erasure are resumable and leave durable evidence

- **Invariant**: Closing an account starts erasure that resumes after a crash,
  never strands a credential, and never deletes data without first recording
  the obligation.
- **Source of truth**: the closed-account row plus the erasure workflow
  evidence, across identity and object stores.
- **Enforced by**: the closure transaction and the resumable erasure workflow.
- **Concurrency / failure**: Each stage is idempotent; a stalled workflow stays
  visible instead of being treated as done.
- **Evidence**: database-lane specs for closure and erasure. Executed for the
  covered stages.
- **Detection**: operator status commands; a stalled workflow is visible as
  open work.
- **Status**: **Implemented, evidence incomplete**. Owners:
  [#2322](https://github.com/AiHub-Ecosystem/aihub-be/issues/2322),
  [#2381](https://github.com/AiHub-Ecosystem/aihub-be/issues/2381), and
  [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259) for customer
  end users. (ADR-0213, ADR-0231.)

## Usage, quota and billing

### I-9 One authenticated request produces at most one billable usage record

- **Intent**: A billable request is counted once, however often its response or
  storage is retried, and the durable record - not the quota counter - is the
  authority for what was used.
- **Source of truth**: `usage_records` in PostgreSQL.
- **Enforced by**: the metering finalizer and the idempotency completion that
  stores the result with its evidence.
- **Concurrency / failure**: A result that could not be stored is never
  billable; a stored result whose metering record was lost is recovered from
  evidence without a second AI call.
- **Evidence**: metering specs covering rejected and slow writes. Executed.
- **Detection**: the usage-completeness report and billing statement are the
  reconciliation path.
- **Status**: **Implemented, evidence incomplete**. The quota projection is
  idempotent per request through a Redis spend claim (#918); the remaining
  write-ordering work is
  [#1979](https://github.com/AiHub-Ecosystem/aihub-be/issues/1979) (**Tracked
  gap**, P2). (ADR-0016, ADR-0019, ADR-0256, ADR-0257.)

### I-10 A Hard stop Organization is never billed above its monthly quota

- **Invariant**: For an Organization with Hard stop, admission fails closed when the
  quota cannot be verified, and the month's bill never exceeds the quota.
  Without Hard stop, usage served while the quota was unverifiable is billable.
- **Source of truth**: the Organization's commercial terms and durable usage.
- **Enforced by**: quota admission and the billing statement.
- **Concurrency / failure**: Admission is best-effort, so a small overshoot may
  be served; the durable evidence, not the counter, settles the bill.
- **Evidence**: ADR-0260 and quota specs. Executed at the component level.
- **Detection**: quota reconciliation and the billing statement.
- **Status**: **Implemented, evidence incomplete**
  ([#263](https://github.com/AiHub-Ecosystem/aihub-be/issues/263), P1).

### I-11 Quota admission, increment and reconciliation agree on one month and one population

- **Invariant**: The count that admits a request, the count that is incremented on completion, and the count that reconciliation restores describe the same Organization, UTC month, and set of quota-bearing records.
- **Source of truth**: durable billable usage; Redis holds only the counter.
- **Enforced by**: the quota counter with its seed and the reconciliation job.
- **Concurrency / failure**: A missing or corrupt counter is `quota_unverified`, never zero; a lost counter is rebuilt from durable usage.
- **Evidence**: counter, seeder and reconciliation specs. Executed.
- **Detection**: reconciliation repairs drift; a sustained repair rate is the
  signal.
- **Status**: **Tracked gap** for month boundaries and population:
  [#919](https://github.com/AiHub-Ecosystem/aihub-be/issues/919),
  [#926](https://github.com/AiHub-Ecosystem/aihub-be/issues/926),
  [#2066](https://github.com/AiHub-Ecosystem/aihub-be/issues/2066). (P1.)

### I-12 Month close and billing adjustments serialize; reports read one snapshot

- **Invariant**: Closing a month and recording an adjustment cannot interleave, and a statement reads one consistent snapshot, so a correction is never half-applied or double-counted.
- **Source of truth**: the billing tables in PostgreSQL.
- **Enforced by**: a shared advisory lock for mutations and repeatable-read reports.
- **Concurrency / failure**: An identical adjustment retry returns its durable result; a closed month refuses a new one.
- **Evidence**: database-lane billing specs. Executed.
- **Detection**: the statement itself; adjustments are auditable.
- **Status**: **Verified** for serialization (ADR-0151). Remaining evidence
  work is owned by
  [#2247](https://github.com/AiHub-Ecosystem/aihub-be/issues/2247) and
  [#2094](https://github.com/AiHub-Ecosystem/aihub-be/issues/2094) (P2).

## Retry, idempotency and duplicate effects

### I-13 One Idempotency-Key names one effect, and its first answer is every answer

- **Invariant**: The same key with the same body returns the stored result without re-dispatch; the same key with a different body conflicts; a used token has no replay grace window.
- **Source of truth**: idempotency records in PostgreSQL, keyed by scope, operation, actor and fingerprint.
- **Enforced by**: the reservation transition predicates and the completion transaction.
- **Concurrency / failure**: A stale writer is fenced by request ID; a detached completion keeps working after the response; an uncertain commit is read back instead of being re-run blindly.
- **Evidence**: service, repository and database-lane specs. Executed.
- **Detection**: no separate detector; conflict and replay are the observable outcomes.
- **Status**: **Implemented**. Owners:
  [#2402](https://github.com/AiHub-Ecosystem/aihub-be/issues/2402) (a key replayed
  across environments), [#1973](https://github.com/AiHub-Ecosystem/aihub-be/issues/1973),
  [#2432](https://github.com/AiHub-Ecosystem/aihub-be/issues/2432) (**Tracked
  gap**, P2). (ADR-0007, ADR-0164.)

### I-14 An uncertain outcome never loses its billing evidence

- **Invariant**: When a dispatch's outcome is uncertain, the attempt evidence and any reported usage are recorded, and an ambiguous attempt is never counted as a definite success or silently forgotten.
- **Source of truth**: dispatch-attempt rows and usage records.
- **Enforced by**: the orchestrator recording attempt evidence before idempotency persistence.
- **Concurrency / failure**: A settled `outcome_unknown` keeps its evidence and stops counting as potentially sending; an unsettled one blocks drain confirmation.
- **Evidence**: orchestrator and metering specs. Executed.
- **Detection**: unresolved-dispatch reporting and the usage-completeness report.
- **Status**: **Implemented, evidence incomplete** (ADR-0092, ADR-0256, #2346).

## Durable delivery

### I-15 An accepted email is delivered at most once per request and failures are counted without exposing recipients

- **Invariant**: An Email Delivery Request is written in the same transaction as the act that needs it, dispatched with bounded retries, and a terminal failure increments a counter without logging the address, token, or body.
- **Source of truth**: the Email Delivery Request outbox row.
- **Concurrency / failure**: A lease bounds one dispatcher per request; provider acceptance is not inbox delivery; cancelled requests are not failures.
- **Enforced by**: the outbox store and poller in Auth.
- **Evidence**: outbox and poller specs. Executed.
- **Detection**: `aihub_email_delivery_failed_total` and one error-level event;
  the outbox runbook is the recovery path.
- **Status**: **Implemented**. Acceptance-identity and tracing evidence are
  owned by [#2338](https://github.com/AiHub-Ecosystem/aihub-be/issues/2338) and
  [#2039](https://github.com/AiHub-Ecosystem/aihub-be/issues/2039). (ADR-0074.)

## Customer data and object lifecycle

### I-16 Upload completion yields one winning asset and keeps storage calls inside a bounded transaction

- **Invariant**: Concurrent completions of one upload produce one published asset, and every retry reports the durable acceptance and retention values. The transaction holds object-storage calls, which is safe only because its deadlines are ordered: storage abort < transaction timeout <= server idle timeout.
- **Source of truth**: the upload rows plus the published object.
- **Enforced by**: the upload session service and the owning module's repository, under row locks.
- **Concurrency / failure**: A failed object write keeps the row a retry can find; the previous Avatar object is deleted outside the transaction (accepted crash window, ADR-0068).
- **Evidence**: upload, sanitizer and integration specs; the deadline ordering is asserted by a spec. Executed.
- **Detection**: no separate detector; orphan sweeps reclaim abandoned objects.
- **Status**: **Implemented**. Remaining serialization and cleanup gaps are
  owned by [#914](https://github.com/AiHub-Ecosystem/aihub-be/issues/914),
  [#1045](https://github.com/AiHub-Ecosystem/aihub-be/issues/1045),
  [#2049](https://github.com/AiHub-Ecosystem/aihub-be/issues/2049) (**Tracked
  gap**, P2). (ADR-0068, ADR-0070, ADR-0196.)

### I-17 Erasure fences new work for the subject and loses no deletion obligation

- **Invariant**: While a subject's erasure runs, new work for that exact subject is refused or held, accepted work drains, and no queued or running worker can recreate erased rows. A transient failure never becomes a permanent rejection.
- **Source of truth**: the erasure workflow steps plus each store's rows.
- **Enforced by**: the fence in admission, the resumable step workflow, and each owning store's bounded erase.
- **Concurrency / failure**: Bounded batches make a restart resumable; steps that cannot run report `held` or `action_required` instead of pretending to finish.
- **Evidence**: database and tenant-isolation specs for the workflow, and the store-step specs. Executed for the covered stores.
- **Detection**: workflow status and step evidence are readable by an operator.
- **Status**: **Implemented, evidence incomplete**. Providers and remaining
  stores are owned by
  [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259),
  [#2322](https://github.com/AiHub-Ecosystem/aihub-be/issues/2322),
  [#2381](https://github.com/AiHub-Ecosystem/aihub-be/issues/2381) (P1).

## Deployment durability

### I-18 A restore recovers durable state within the accepted RPO and re-applies restrictive acts

- **Invariant**: After a restore, the database reflects a point at most one hour old, the loss window is accounted for, and security acts committed after the restore point are re-applied.
- **Source of truth**: the backup dumps plus the off-database security journal.
- **Enforced by**: the backup job, `restore:reapply`, the restore fence, and the post-restore checklist.
- **Concurrency / failure**: The fence stops every writer during the restore; traffic reopens only after the checklist and the token wait.
- **Evidence**: `scripts/ops/backups/ship-security-journal.sh` ships the journal;
  `test/db/auth/restore/security-journal-restore-rehearsal.spec.ts` rehearses
  the journal restore; `.github/workflows/restore-rehearsal.yml` runs
  `scripts/ops/backups/restore-postgres-rehearsal.sh` weekly off-host and
  `scripts/ops/backups/check-r2-bucket-rules.mjs` daily against
  `ops/backups/r2-bucket-rules.json`. Production evidence is still required.
- **Detection**: backup success checks, `ops/status.sh`, and the rehearsal schedule.
- **Status**: **Tracked gap**:
  [#2438](https://github.com/AiHub-Ecosystem/aihub-be/issues/2438),
  [#2440](https://github.com/AiHub-Ecosystem/aihub-be/issues/2440),
  [#2451](https://github.com/AiHub-Ecosystem/aihub-be/issues/2451),
  [#2454](https://github.com/AiHub-Ecosystem/aihub-be/issues/2454). (P1.
  ADR-0165, ADR-0263, ADR-0265.)

### I-19 Adoption history never reads missing evidence as zero traffic

- **Invariant**: A Public API major's retirement decision treats an inconclusive stretch as "every Organization ever recorded is an Active Consumer", never as no traffic, and one batch is applied at most once.
- **Source of truth**: the public API major usage records.
- **Enforced by**: the usage flusher's retained batch and the report's coverage union.
- **Concurrency / failure**: A backward clock step invalidates a batch instead of corrupting it; shutdown keeps retained batches.
- **Evidence**: flusher and report specs. Executed.
- **Detection**: the adoption report itself.
- **Status**: **Implemented**. Evidence gaps are owned by
  [#2004](https://github.com/AiHub-Ecosystem/aihub-be/issues/2004),
  [#2175](https://github.com/AiHub-Ecosystem/aihub-be/issues/2175),
  [#2210](https://github.com/AiHub-Ecosystem/aihub-be/issues/2210). (ADR-0136.)

---

## Accepted trade-offs recorded here

- **Storage inside a completion transaction** (I-16) is deliberate, not an
  oversight: the alternative loses the row/object link a retry depends on. The
  connection-budget headroom it consumes is a separate, unapproved question
  ([#560](https://github.com/AiHub-Ecosystem/aihub-be/issues/560),
  [#588](https://github.com/AiHub-Ecosystem/aihub-be/issues/588)).
- **Best-effort quota admission** (I-10) accepts a small overshoot; durable
  usage and the Hard stop settle the bill (ADR-0260).
- **Redis is never a source of truth** for identity, usage, quota or
  idempotency; a lost counter degrades to `quota_unverified` and is rebuilt.
- **Row-level security is a backstop being adopted**, not a current guarantee
  for most tables (I-01).
- **An open issue is not evidence that its behavior works.** Every "Tracked
  gap" above means exactly that.
