# ADR-0231: Run Cross-Store Erasure Through Durable Forward Recovery

- Status: Accepted — approved by AIHUB owner @lengocanh2005it on 2026-12-05 in [#407](https://github.com/AiHub-Ecosystem/aihub-be/issues/407); Amended 2026-12-15 and 2026-12-23 by #2259; [ADR-0278](0278-the-security-journal-ships-from-a-host-job-and-replays-net-acts-in-order.md) sets what restore replay must reach before traffic reopens; object-backup scope and retention amended by [ADR-0288](0288-avatar-and-writing-chart-backups-follow-the-postgres-recovery-window.md); Amended 2027-01-02 by [#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781) (AI Speaking erasure exception and legacy v1 records)
- Date: 2026-12-05
- Related issues: [#407](https://github.com/AiHub-Ecosystem/aihub-be/issues/407), [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288), [#287](https://github.com/AiHub-Ecosystem/aihub-be/issues/287), [#70](https://github.com/AiHub-Ecosystem/aihub-be/issues/70), [#72](https://github.com/AiHub-Ecosystem/aihub-be/issues/72), [#511](https://github.com/AiHub-Ecosystem/aihub-be/issues/511), [#876](https://github.com/AiHub-Ecosystem/aihub-be/issues/876), [#386](https://github.com/AiHub-Ecosystem/aihub-be/issues/386), [#875](https://github.com/AiHub-Ecosystem/aihub-be/issues/875), [#601](https://github.com/AiHub-Ecosystem/aihub-be/issues/601), [#1991](https://github.com/AiHub-Ecosystem/aihub-be/issues/1991), [#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781)
- Related ADRs: [ADR-0074](0074-transactional-email-outbox.md), [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md), [ADR-0208](0208-speaking-result-ownership-erasure-and-job-completion.md), [ADR-0209](0209-user-account-closure.md), [ADR-0213](0213-resumable-user-account-erasure.md), [ADR-0214](0214-erase-closed-account-avatars-at-origin.md), [ADR-0216](0216-redact-ownership-transfer-audit-detail.md)

## Context

Issue #407 asks how AIHUB coordinates a business operation that must change
several stores without one database transaction. The first consumer is the
two erasure workflows in #288: closure and erasure of one AIHUB User Account,
and erasure of one `(Organization, End-User ID)` pair. These are separate
subjects and lifecycles.

Account closure and several local erasure capabilities already have accepted
decisions. ADR-0208 implements Speaking-local ownership erasure and atomic
async result/ownership settlement, but the parent still owns admission fencing,
draining synchronous work, coordinating every runtime database and provider,
and reporting overall completion. ADR-0213 provides a resumable Operator
command; it does not provide a durable parent workflow or automatic recovery.

The current provider evidence does not establish an executable deletion
contract for every required recipient. AI Speaking has no end-user deletion
route in the reviewed contract; model-provider retention and account-specific
terms are incomplete under #875. Avatar origin deletion also does not remove
an already-cached public response: the configured freshness lifetime is one
hour. The design must preserve these as visible boundaries rather than infer
completion from a successful local delete.

## Decision

### 1. Applicability and authority

Use this recovery pattern for irreversible cross-store erasure and for another
consumer only when its effects, repeatability and recovery semantics fit. The
pattern does not replace the transactional email outbox or scheduled
reconciliation contracts, and it does not introduce a general workflow engine.
Temporal and DBOS remain future evaluations under #1051 and #1752.

The first consumers are separate workflow kinds:

- **Account erasure:** the terminal Account closure transaction remains the
  first access-control action under ADR-0209 and ADR-0210. It commits even if
  later erasure preconditions are missing; no later failure reopens the
  account. ADR-0213's `user:erase` remains the Operator inspection/resume
  command, backed by durable workflow progress. Customer Web keeps its
  `204`/`202` distinction for complete/incomplete erasure.
- **Customer End-User erasure:** scope every operation to the exact
  `(organization_id, end_user_id)` pair. It does not close an AIHUB User
  Account or permanently ban that End-User ID.

### 2. Durable workflow and step identity

Postgres is the source of truth. Accepting an erasure request creates a durable
workflow record with an immutable `operation_id` and the applicable subject
key. Every step has its own durable status, attempts, safe last-error code,
completion evidence and timestamps. A step's local Postgres effects and its
progress commit in one transaction wherever they share a database transaction.
Production and Sandbox databases, object-storage namespaces, provider effects
and policy-retention boundaries have separate step evidence.

Each external effect uses a stable logical operation identity across retry,
restart, query and late response. It is distinct from an attempt ID or request
ID. The step records the provider's actual deduplication, status-query or
repeatable-delete contract. A request being sent or acknowledged alone is not
completion evidence. When the outcome is uncertain and repetition is not
proven safe, the step becomes unresolved and is not automatically called
again.

Workflow and step records contain only the identifiers and evidence needed for
recovery. They never contain raw request bodies, essays, audio, credentials or
raw downstream responses. Public callers see only coarse states such as
`accepted`, `in_progress`, `completed` and `action_required`; Operator evidence
uses safe error codes and per-store outcomes.

### 3. Preflight, admission fence and ordering

Record a request and expose `action_required` when a required store lacks an
owner-approved disposition or a required external contract. Do not start
destructive erasure steps until every required store has an approved
disposition and every required external boundary has a verified contract.
Account closure is the exception only for its terminal access-control
transaction described above; its data-erasure steps still obey preflight.

For Customer End-User erasure, acquire a durable admission fence for the exact
subject across all instances before draining work. Keep the fence while
required work remains unresolved or abandoned. An Operator may release it
early only through a separate audited override that names the remaining risk;
that override never marks erasure complete.

The parent workflow follows this order:

1. Establish the subject fence and stop new work on every serving instance.
2. Drain or durably account for already-admitted synchronous and asynchronous
   work. A timeout, client disconnect, expired lease or process-local counter
   does not prove that work has settled.
3. In each relevant database, settle dispatched work and metering obligations,
   then erase Speaking grading jobs before Speaking result ownership. Preserve
   ADR-0159's no-automatic-redispatch rule; preserve ADR-0208's atomic success
   and ownership boundary.
4. Erase or apply the approved retention disposition to each local database
   and object-storage step. Object absence is completion only when the storage
   adapter's contract establishes repeatable deletion and absence.
5. Execute provider steps only under their verified contract. Keep a required
   provider step unresolved/action-required while its contract or outcome is
   unknown.
6. Confirm public-cache and restore-replay requirements, then report
   completion only after every required step has evidence for its approved
   disposition.

Release the fence after completion. A later authorized operation may create
new data; erasure is not a permanent ban.

### 4. #288 store and step inventory

The following inventory is the parent-workflow scope. Each database, runtime
scope, object namespace, provider and retention boundary records its own
outcome; a successful local transaction does not imply overall completion.

| Workflow/store                  | Required disposition and completion evidence                                                                                                                                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AIHUB User Account closure      | Commit the terminal `closed` transition, session/token revocation, membership release and required audit evidence as ADR-0209/0210 specify. Sole-owner refusal remains unchanged.                                                                                                                  |
| User Account identity and audit | Apply ADR-0209, ADR-0213 and ADR-0216 dispositions; retain required audit evidence and confirm permitted redactions before releasing identifying lookup values.                                                                                                                                    |
| User Account Avatar             | Apply ADR-0214's origin object, record and upload-grant checks. Completion also requires cache propagation evidence under decision 6.                                                                                                                                                              |
| Speaking admitted work          | Fence and drain relevant synchronous work; settle already-dispatched usage. Delete subject jobs before ownership in each runtime database, then erase ownership in each database as ADR-0208 requires.                                                                                             |
| Speaking audio                  | Include upload intents, publication records, completed assets and their private objects. An in-flight write remains incomplete until the storage boundary is settled.                                                                                                                              |
| Writing chart and practice data | Include chart upload records and staging/published origin objects, plus Writing practice-session assignments under ADR-0215. Public-cache disposition is separate from origin deletion.                                                                                                            |
| `usage_records`                 | Preserve the 13-calendar-month billing rows required by ADR-0023 while removing the End-User association, provided Organization-level billing/reconciliation remains correct. ADR-0231 authorizes that exception, subject to verification and aligned privacy documentation before implementation. |
| `idempotency_records`           | After admitted work is settled, remove records for the exact subject because stored replay responses may contain grading output. This ends their normal replay availability for that subject.                                                                                                      |
| Logs and telemetry              | Use the approved per-source retention or redaction disposition owned by #601. Record the applicable retention evidence; do not claim that an unaddressable log was deleted by subject.                                                                                                             |
| AI Services and model providers | Use only verified provider deletion or finite-retention contracts. A retention-only disposition records the verified expiry and any contractual deletion lag; an unknown account contract or unknown outcome remains action-required.                                                              |
| Backups and restore             | Preserve a minimal erasure record outside the restored database and replay it before traffic or public object reads reopen, following #876. Object-backup scope and retention remain subject to #386; no object-backup bound is assumed here.                                                      |

The metering change is an approved exception to the broad retention rule in
ADR-0023, not a change to that accepted record by implication. Implementation
must verify that removing the End-User association preserves Organization-level
usage reporting and billing and update the aligned privacy documentation.

### 5. External effects, compensation and retention

Before implementation, every external step identifies its logical operation,
actual provider contract, repeat/delete semantics, status query and restart
outcome when acknowledgement is lost. A missing provider deletion endpoint is
not replaced by an invented request. If a required provider has no verified
disposition, the workflow remains action-required and does not begin
destructive erasure steps.

Irreversible deletion uses forward recovery. Compensation is allowed only for
an effect with an owner-approved compensating business operation and
settlement policy. Its intent must be durable or reliably reconstructible
before the effect starts. Compensation must handle absent, completed and
uncertain effects; its own failure is durable and resumable.

Deadlines and retry horizons are step-specific and come from verified provider
or storage contracts. There is no universal retry deadline. When a safe retry
horizon expires without evidence, stop automatic calls and expose
`action_required`. Retain the minimum evidence necessary while required work
is unresolved; completed workflow evidence follows its approved retention
policy.

Retention can be an approved disposition without claiming physical deletion.
For Avatar, the configured public response has `max-age=3600`; the parent
workflow remains incomplete until one hour after origin deletion or equivalent
cache-purge/tombstone evidence is established. For other public assets, use
their own approved cache and CDN contract; origin deletion alone is not enough.

### 6. Execution and Operator intervention

Use Postgres polling, bounded leases and recovery sweeps as the baseline.
Claim and settle one step at a time, with claim identity that prevents an old
worker from mutating a replacement claim. Coordinate lease-clock and stale
claim work with #1991. ADR-0184 remains a proposed evaluation, not an already
available production fence.

Operator `resume` retries only steps whose contracts still permit it.
Operator `abandon` stops automatic retries but preserves workflow evidence,
unresolved steps and the cleanup obligation. Neither command can turn
incomplete required work into successful erasure. A late response is retained
as evidence against the same logical operation; its handling must not dispatch
another effect or silently clear the admission fence.

Cancellation before any destructive effect may stop the workflow. After an
irreversible effect, cancellation cannot restore deleted data or waive
required cleanup. Termination and shutdown leave durable progress for recovery.

### 7. Crash/restart proof

Record the workflow's crash/restart cases in #511, separately from the
dependency fault-injection work in #328. Each row names durable state, allowed
repeat behavior, restart outcome, provider-call cardinality, visible unresolved
state and test owner. At minimum cover:

| Interruption boundary                                     | Required restart behavior                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Before an external call                                   | Resume the step only if its current claim is owned and its contract permits the call.                                    |
| Effect completed, acknowledgement or progress not durable | Query or repeat only under the verified contract; otherwise remain unresolved/action-required.                           |
| During compensation                                       | Resume the durable compensation intent without losing its own failure evidence.                                          |
| Compensation completed, completion not durable            | Reconcile the effect before repeating compensation; persist completion only with evidence.                               |
| Repeated recovery                                         | Preserve one logical operation identity and do not repeat an unsafe effect.                                              |
| Late response after takeover or abandonment               | Attach evidence to the original logical operation; do not authorize another dispatch or automatically release the fence. |

The implementation plan must include real-database tests for local step and
progress atomicity, tenant isolation, both async Speaking completion/erasure
orders, and every runtime database target. Process-termination/restart tests
must prove recovery at each external boundary; a passing unit suite or an open
issue is not that evidence.

## Considered options

- **Best-effort deletion followed by success:** rejected because a missing
  store acknowledgement can leave required data behind while callers are told
  erasure completed.
- **Rollback all completed steps:** rejected for irreversible deletion and
  provider effects without an approved compensating operation.
- **Adopt Temporal or DBOS now:** deferred. The current first consumer needs
  durable erasure progress, not a general engine; future accepted multi-step
  grading pipelines remain under #1051/#1752.
- **Change the existing single-dispatch Speaking retry policy:** rejected.
  ADR-0159's durable dispatch mark and no-automatic-redispatch rule remain
  unchanged.

## Consequences and approval boundary

Postgres remains authoritative, and the existing queue may only wake or
distribute work; losing that wake-up cannot erase an accepted workflow. The
pattern adds durable step progress, per-store evidence, Operator visibility
and claim fencing to the erasure parent. A verified provider retention-only
step can keep the subject fenced until its recorded expiry and contractual
deletion lag have passed.

This record is Accepted by the AIHUB owner in #407. Implementation, the #288
consumer linkage, architecture-guidance links and release approval remain
separate work. Until the provider and object-backup facts are verified, this
ADR does not claim complete erasure guarantees or implementation evidence.

## Amendment (2026-12-15, #2259)

Customer End-User erasure (#2259) amends this record as follows; the owner
accepted decisions D1–D8 and D4′ in the implementation session on 2026-12-15.

- **Preflight per dependency (D5)** refines section 3: a destructive step waits
  only on unresolved provider steps that need its data. Speaking jobs and
  result ownership wait on a Speaking provider contract; independent steps
  run. The workflow never reports `completed` while any required step is
  unresolved or held.
- **Postgres-clock leases (D3)** for the End-User workflow: lease write and
  reclaim both use Postgres `now()` in SQL, with a claim token fencing stale
  workers. Each tier sweeps only its own environment; the Production tier
  also runs control-plane steps.
- **Subject-scoped drain (D4′):** `idempotency_records` gains a nullable
  `end_user_id`, written at insert for user-scoped gateway operations. A
  runtime drain step completes only when the fence is older than the maximum
  request deadline **and** no `pending` record remains for the subject in that
  database.
- **`usage_records.actor_id` nulling (D7):** `actor_id` becomes `NULL` for the
  subject; rows stay for the 13-month billing window. Organization billing
  totals must be unchanged (test-proven).
- **Logs retention:** the `logs` step completes 30 days after
  `fence_started_at` with the retention evidence from the personal data
  inventory, while the fence holds until then.
- **Live-job gate on job erasure (2026-12-28, #2259):** `speaking_grading_jobs`
  shares the live-job gate with `usage_records`, so the gate now enforces
  section 3, step 3 (settle dispatched work and metering before erasing jobs).

## Amendment (2026-12-23, #2259): Sandbox reaches the workflow

The workflow is stored only in the Production control-plane database, but the
Sandbox tier read its own database: its sweep was refused on every run, and its
admission fence never saw a workflow. The owner approved this change on
2026-12-23.

- **One shared login.** Sandbox reads the fence and records its steps through
  `aihub_sandbox_reader`, the login it already holds for authentication
  (ADR-0244 decision 2). A second login would sit in the same rendered secret
  directory, so it would add a credential without separating anything.
- **The database limits that login.** Row policies let it update only `sandbox`
  steps. It can mark a workflow `completed` only when every step is complete,
  and can never abandon or reopen one. It cannot read the support reference or
  the operator's name, and cannot insert or delete rows.
- **Residual risk.** A compromised Sandbox process can read which End-User IDs
  are being erased, and can falsely complete Sandbox steps. It cannot change
  Production or control-plane steps, or lift the fence while they are open.
- **Rejected:** running Sandbox steps from the Production tier, which would give
  a Production process Sandbox database and storage credentials (ADR-0244).

## Amendment (2027-01-02, #2781): AI Speaking erasure

The AI Speaking team answered AIHUB's contract questions for
`DELETE /v1/privacy/user-data` on 2027-01-02
([ai-speaking-privacy-erasure-v1.md](../contracts/ai-services/ai-speaking-privacy-erasure-v1.md)).
The AIHUB owner made two decisions the same day:

- **Permanent-erasure exception.** AI Speaking is an exception to "erasure is
  not a permanent ban" in sections 1 and 3. After erasure, the provider keeps a
  keyed hash of the `(Organization ID, End-User ID)` pair permanently and never
  stores results for that pair again. A later question grading call can return
  `200` while reading that result back returns `404`. Customers must not reuse
  an erased End-User ID. AIHUB's own admission fence and local stores remain
  non-permanent.
- **Legacy v1 records stay.** Old v1 records created before 2026-10-31 are not
  erased automatically. They are stored under one shared default Organization
  value, so calling the route with that value could delete another
  Organization's learner who has the same End-User ID. They are recorded as
  remaining data in the
  [personal data inventory](../privacy/personal-data-inventory.md).

The `speaking_provider` step calls the route with the original `org_...` value
and then with `speakingSandboxOrganizationId(organizationId)` (ADR-0140
decision 2), completing only when both calls return `2xx`. The step stays off
until the erasure token is delivered into Vault, the owner approves, and the
key-recovery condition in
[vault-recovery.md](../operations/vault-recovery.md#current-state) is settled.
