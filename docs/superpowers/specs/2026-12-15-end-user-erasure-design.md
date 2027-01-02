# Customer End-User erasure workflow (#2259)

- Date: 2026-12-15
- Issue: [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259), parent [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288)
- Governing decision: [ADR-0231](../../adr/0231-durable-cross-store-erasure-recovery.md), amended by this work (preflight per dependency, Postgres-clock leases, subject-scoped idempotency drain)
- Approval: the owner accepted decisions D1–D8 and D4' in the implementation session on 2026-12-15.

## Goal

Erase one `(organization_id, end_user_id)` subject across every AIHUB-owned store in both runtime databases, with durable per-step progress, a subject admission fence, bounded batches, automatic recovery, and honest `action_required` reporting for every boundary AIHUB cannot yet confirm.

Out of scope: a customer-facing route (follow-up issue; needs Customer Web), User Account erasure (already implemented), provider contracts that do not exist yet.

## Topology facts

- The control-plane database is `aihub`, shared by both tiers. Production runtime data also lives in `aihub`; Sandbox runtime data lives in `aihub_sandbox`.
- Each tier's Operator CLI reaches the control plane and only its own runtime database (ADR-0244).
- Runtime tables are Organization-scoped through `organizationTransaction` (RLS backstop).
- Gateway idempotency records carry `actor_scope` `''` or `sandbox`, not the End-User ID; pending records carry no subject.

## Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Entry point is the Operator CLI: `end-user:erase` (start), `end-user:erasure-status`, `end-user:erase-resume`, `end-user:erase-abandon`. Start requires `--organization`, `--end-user`, `--reason` (support reference), `--actor`, `--reviewed true` and the usual `--target`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D2  | Workflow and step tables live in the control plane. A non-terminal workflow is the admission fence for its subject in both tiers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D3  | Each tier runs `end-user:erase-sweep` from the host crontab every 5 minutes and executes only steps for its own environment (plus control-plane steps on the Production tier). Leases use Postgres `now()` for both write and reclaim; a claim token fences stale workers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D4' | `idempotency_records` gains a nullable `end_user_id`, written at insert for user-scoped gateway operations. A runtime drain step completes only when the fence is older than the maximum request deadline **and** no `pending` record remains for the subject in that database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D5  | Preflight is per dependency: a destructive step waits only on unresolved provider steps that need its data. Speaking jobs and result ownership wait on a Speaking provider contract; independent steps run. The workflow never reports `completed` while any required step is unresolved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D6  | Every delete or update runs in bounded keyset batches (default 500 rows) and records per-batch counts in step evidence. The three existing primitives gain a batch limit. After each batch the store counts the subject rows it still holds (`pending`, read or not), and the step completes when that count is zero, never on how many rows the batch erased (#2497). A batch is a pass that erased at least one row (a counter erased, deleted or anonymized above zero); a drain wait, or a pass whose store refused or whose upload URL was live (all counters zero), keeps its latest snapshot and adds no batch. Step evidence keeps the last 20 batches with a `batch_count` of every batch recorded, so the per-store totals stay exact and a capped list never reads as the whole history. `batch_count` counts batches recorded since per-batch evidence shipped: evidence written before that has no batch list, so its total is not reconstructed into a count. |
| D7  | `usage_records.actor_id` becomes `NULL` for the subject; rows stay for the 13-month billing window. A test proves Organization billing totals are unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D8  | Writing provider erasure calls `DELETE /v1/privacy/user-data` with a dedicated optional credential. Missing credential or `401` → `action_required`, no retry. A `503` with `Retry-After` is retried; one without is the non-retryable `erasure_disabled` answer and becomes `action_required` (`provider_disabled`). The body is never read. Speaking provider, logs and backups are recorded dispositions (see Steps).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Data model

Control plane (migration 0107):

```
end_user_erasure_workflows
  operation_id     text PK            -- eue_<ulid>
  organization_id  text NOT NULL
  end_user_id      text NOT NULL
  status           text NOT NULL      -- in_progress | action_required | completed | abandoned
  reason           text NOT NULL      -- support reference, <= 500 chars
  requested_by     text NOT NULL      -- Operator user account id
  fence_started_at timestamptz NOT NULL DEFAULT now()
  created_at, updated_at, completed_at
  UNIQUE (organization_id, end_user_id) WHERE status IN ('in_progress','action_required')

end_user_erasure_steps
  operation_id   text FK -> workflows ON DELETE CASCADE
  environment    text   -- production | sandbox | control_plane
  step_name      text
  status         text   -- pending | running | completed | unresolved | action_required | held
  attempts, last_error_code, completion_evidence jsonb, cursor jsonb,
  claim_token bigint, claimed_by, lease_expires_at, not_before timestamptz,
  created_at, updated_at
  PK (operation_id, environment, step_name)
  INDEX (environment, status, lease_expires_at)
```

Runtime databases (same migration, applied to both): `idempotency_records.end_user_id text NULL` and a concurrently built partial index on `(organization_id, end_user_id) WHERE end_user_id IS NOT NULL`.

Evidence JSON never holds request bodies, essays, audio, credentials or raw downstream responses: only counts, safe codes, timestamps and provider status codes.

## Steps

Order is per environment; a step starts only after its predecessors in the same environment completed (or, for D5 holds, the step stays `held`).

| Environment         | Step                           | Effect / evidence                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| production, sandbox | `drain`                        | Fence age ≥ the longest route deadline (300 s) and no `pending` idempotency row for the subject. Evidence: checked-at.                                                                                                                                  |
| production, sandbox | `writing_chart_uploads`        | Existing `EraseWritingChartUploads`; repeats until `pending = 0`.                                                                                                                                                                                       |
| production, sandbox | `speaking_audio`               | New primitive: open/expired intents and accepted assets with their private objects; objects first, pending while an upload URL or publication lease is live.                                                                                            |
| production, sandbox | `speaking_grading_jobs`        | Existing primitive, batched. `held` until the Speaking provider step has a contract, and waits while any Speaking job is live or freshly finished for the subject ([notes](#usage-and-speaking-jobs)).                                                  |
| production, sandbox | `speaking_result_ownership`    | Existing primitive, batched, after jobs. `held` like jobs.                                                                                                                                                                                              |
| sandbox             | `writing_practice_assignments` | Batched delete, after `writing_provider` confirms for every upstream the subject used.                                                                                                                                                                  |
| sandbox             | `writing_dev_provider`         | D8 call for Writing Dev when the subject has Sandbox Dev assignments; a Sandbox step because only that tier reads its assignments and holds the Dev credential (ADR-0244).                                                                              |
| production, sandbox | `writing_practice_attempts`    | Batched delete of the subject's attempts (#2415); runs before grades and exercises so a crash between batches leaves rows the next sweep finds.                                                                                                         |
| production, sandbox | `writing_practice_grades`      | Batched delete of the subject's grades (#2415), after attempts.                                                                                                                                                                                         |
| production, sandbox | `writing_practice_exercises`   | Existing `EraseWritingPracticeExercises`; one atomic delete per subject pair after attempts and grades; removes exercise snapshots, their embedded questions and session bindings.                                                                      |
| production, sandbox | `idempotency_records`          | Batched delete by `end_user_id`, by `metering_evidence->>'actorId'`, and practice replays by `response_body->>'end_user_id'`.                                                                                                                           |
| production, sandbox | `usage_records`                | Batched `actor_id = NULL`; runs only when no queued or running Speaking job remains for the subject (fail-closed); [notes](#usage-and-speaking-jobs). Sandbox also waits for `writing_dev_provider`, not for `writing_practice_assignments`.            |
| control_plane       | `writing_provider`             | D8 call for Writing Production.                                                                                                                                                                                                                         |
| control_plane       | `speaking_provider`            | Calls `DELETE /v1/privacy/user-data` with the original `org_...` value and `speakingSandboxOrganizationId` (#2781), configured with `AIHUB_SPEAKING_PRIVACY_ERASURE_URL`/`_TOKEN_FILE`. Stays off (`action_required` / `not_configured`) until enabled. |
| control_plane       | `logs`                         | Completes 30 days after `fence_started_at` with the retention evidence from the personal data inventory (A8).                                                                                                                                           |
| control_plane       | `backups`                      | Completes when the erasure record is present for restore replay (the workflow row itself, #876); records the 365-day dump bound.                                                                                                                        |

The workflow is `completed` only when every step is `completed`; any `unresolved` or `action_required` step makes it `action_required`, while a `held` step leaves it `in_progress` because the sweep re-evaluates it. Completion and abandonment release the fence; `action_required` keeps it.

### Usage and Speaking jobs

`speaking_grading_jobs` and `usage_records` share the same live-job gate (#2494, #2259): neither runs while any Speaking job is queued, running, or within the two-minute settle window after completion. Without that gate on `speaking_grading_jobs`, deleting a running job would drop it from the live count, let `usage_records` complete, and let the late worker finalize metering with the End-User ID. The job steps stay `held` until the Speaking provider has a contract (#288), so `usage_records` still does not wait for job erasure itself—that would keep the subject's ID in usage for as long as the contract is missing.

A finished job keeps `metering_evidence` with the End-User ID, and the recovery sweep (ADR-0257) can write a missing usage row from it after `usage_records` has completed. While the subject is fenced, recovery writes that row without `actor_id`; if the fence cannot be read, it writes nothing and tries again on the next tick. Unless an operator abandons the erasure, the fence holds until every step is complete, including the one that deletes the job and its evidence.

A worker marks its job finished just before it writes the usage row. So a job also counts as live for two minutes after it finishes, the same time the job sweep allows for that write before it releases the quota reservation (#2259).

## Components

- `src/modules/privacy/` (new single-capability module, flat layers): workflow domain rules (step graph, status derivation, holds), application service (`StartEndUserErasure`, `RunEndUserErasureSweep`, `ReadEndUserErasureStatus`, `AbandonEndUserErasure`), ports for each store step, Postgres workflow repository.
- Store steps stay with their owners behind `public/` facades: Speaking (audio primitive, batched jobs/ownership), Writing (charts, practice assignments), Idempotency (subject erasure + drain probe), Metering (usage anonymization).
- Fence: an `EndUserErasureFencePort` read in `UserIdentityGuard` after the End-User ID resolves; refusal is `409 END_USER_ERASURE_IN_PROGRESS`, `retryable: false`, before dispatch, quota and idempotency.
- Writing provider adapter: CLI-side HTTP client in `src/cli/clients/`, configured with `AIHUB_WRITING_PRIVACY_ERASURE_URL`/`_TOKEN_FILE` for Production and Dev.
- CLI: handlers under `src/cli/commands/privacy/`, dispatch in `scripts/cli/cli.mjs`; crontab entry `end-user-erase-sweep`.

## Error handling

- Database outage in a step → step `unresolved` with `database_unavailable`, retried next sweep.
- Chart object delete failure → the upload stays pending; the step stays `running→pending` with counts (`erased`, `pending`).
- Speaking audio object delete failure → `EraseSpeakingAudio` throws `storageUnavailable`; the step becomes `unresolved` with `storage_unavailable` and is retried next sweep.
- Provider uncertain outcome (timeout after send) → `unresolved`; retried only because the Writing delete is idempotent by contract.
- Stale claim → `recordStep` refuses; the late result is logged as evidence only.

## Testing

- Unit: step graph, status derivation, hold rules, batch cursor logic, fence refusal mapping, Writing response classification.
- `test/db/`: one subject erased across Production and Sandbox databases while another Organization and another End-User with the same ID stay intact; retry; crash between batch and progress; late Speaking worker completion after jobs erasure; unavailable store; billing totals unchanged after anonymization; drain blocked by a pending idempotency row.
- CLI specs for the four commands and the sweep.
- Not applicable ([#2280](https://github.com/AiHub-Ecosystem/aihub-be/issues/2280) closed as not planned): a spec with one session key shared by two subjects. The stored `session_key` is already the SHA-256 over environment, Organization, End-User, and session UUID (`createPracticeSessionExerciseAdapter` in `src/downstream/writing/writing-micro-exercises.adapters.ts`), so two subjects cannot share a stored key. The assignment DELETE still carries the Organization and End-User predicate as defense in depth.
- Real object store: `test/db/sandbox/end-user-erasure-real-object-store.spec.ts` runs the chart and Speaking audio steps against a real SeaweedFS named by `OBJECT_STORE_TEST_ENDPOINT` (see `docs/agents/verification.md`). Locally it is skipped, never faked, without one; in CI the database job starts SeaweedFS itself and a missing endpoint fails the spec instead of skipping it.
- Two-database proof: `test/db/sandbox/end-user-erasure-real-stores.spec.ts` sweeps one subject over the Production and Sandbox runtime clients with the production step map (`operatorErasureSteps`) over the real idempotency, usage, chart, Speaking and Sandbox-assignment stores, with a deterministic completed Writing provider injected. Labelled by database and owner, it asserts exactly that the subject's idempotency, chart, Speaking-audio and practice rows are erased and its usage rows are anonymized in both databases (`actor_id` set to NULL with the rows kept for the billing window, D7), that the Sandbox assignments lose only the subject's row, and that another Organization sharing the End-User ID and another End-User sharing the Organization keep their rows. Speaking jobs and result ownership stay held by the Speaking provider step (#288), so every owner's job and ownership rows are asserted to survive. Its chart objects use the in-memory bucket and its audio deletes a no-op stub, which the real-object-store spec above covers separately; `test/db/writing/end-user-erasure-two-databases.spec.ts` adds direct chart and usage primitives on the Sandbox database.
