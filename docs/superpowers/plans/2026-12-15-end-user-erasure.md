# Customer End-User Erasure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Erase one `(organization_id, end_user_id)` subject across both runtime databases through a durable, fenced, batched, automatically recovered workflow (#2259).

**Architecture:** A new single-capability `privacy` module owns the workflow (control-plane tables, step graph, sweep). Store steps stay with their owning modules behind `public/` facades. Each tier's Operator CLI sweep executes its own environment's steps; the Production tier also runs control-plane steps. A non-terminal workflow fences the subject in `UserIdentityGuard`.

**Tech Stack:** NestJS/Fastify, Prisma 7 raw SQL through existing helpers, Postgres, Jest (unit + `test:db`), Bun scripts, Operator CLI (`scripts/cli/cli.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-15-end-user-erasure-design.md`

## Global Constraints

- Every subject predicate includes `organization_id` and `end_user_id`; runtime-table work uses `organizationTransaction`.
- Batches: default 500 rows, keyset ordered; no unbounded `DELETE`/`UPDATE`.
- Leases: `lease_expires_at = now() + interval '60 seconds'` and reclaim `lease_expires_at <= now()`, both in SQL.
- Evidence JSON: counts, safe codes, timestamps, HTTP status only.
- New error code `END_USER_ERASURE_IN_PROGRESS` → HTTP 409, `retryable: false`.
- Non-spec `src/` files ≤ 500 code lines; layer folders ≤ 20 direct entries; `test/db/*` folder ≤ 15 entries.
- `$queryRawUnsafe`/`$executeRawUnsafe` take a same-file `const` SQL string and bound parameters.
- Commit headers: Conventional Commits, scope lowercase, ≤ 100 chars, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run `bun run check:changed` after each task; `bun run verify` once at the end.

---

### Task 1: Record the decisions and ownership

**Files:**

- Modify: `docs/adr/0231-durable-cross-store-erasure-recovery.md` (status line + new "Amendment 2026-12-15" section)
- Modify: `docs/adr/README.md` (status cell must match)
- Modify: `.github/CODEOWNERS` (add `src/modules/privacy/ @lengocanh2005it`)
- Modify: `.claude/agents/business-modules.md` (add `src/modules/privacy/**`, mention single-capability flat layers)
- Modify: `AGENTS.md` (Source boundaries: add Privacy to the flat-layer list)

- [ ] **Step 1:** Append to ADR-0231 an "Amendment (2026-12-15, #2259)" section recording: preflight per dependency (D5), Postgres-clock leases for the End-User workflow (D3), the drain proof by subject-scoped `pending` idempotency rows plus deadline age (D4'), `usage_records.actor_id` nulling (D7), and that `logs` completes after the 30-day retention bound while the fence holds. Add "Amended 2026-12-15 by #2259" to the Status line and the README cell.
- [ ] **Step 2:** Update CODEOWNERS, the business-modules role and AGENTS.md as listed.
- [ ] **Step 3:** Run `bun run check:changed`; expect PASS (doc-drift, prettier).
- [ ] **Step 4:** Commit `docs(adr): amend ADR-0231 for customer end-user erasure (#2259)`.

### Task 2: Schema and migration

**Files:**

- Create: `prisma/migrations/0107_end_user_erasure/migration.sql`
- Modify: `prisma/schema.prisma` (models `EndUserErasureWorkflow`, `EndUserErasureStep`; `IdempotencyRecord.endUserId`)
- Test: `test/db/tenant-isolation/end-user-erasure.migration.spec.ts`

**Produces:** tables `end_user_erasure_workflows`, `end_user_erasure_steps`; column `idempotency_records.end_user_id`.

- [ ] **Step 1: Write the failing migration spec** asserting, in a `test:db` database: both tables exist with the PK `(operation_id, environment, step_name)`; the partial unique index rejects a second active workflow for the same subject but allows one after the first is `completed`; `idempotency_records.end_user_id` exists and is nullable; status `CHECK` constraints reject unknown values.
- [ ] **Step 2:** Run `bun run test:db -- test/db/tenant-isolation/end-user-erasure.migration.spec.ts`; expect FAIL (relation does not exist).
- [ ] **Step 3: Write the migration**

```sql
-- Customer End-User erasure workflow (#2259, ADR-0231).
CREATE TABLE end_user_erasure_workflows (
  operation_id     text PRIMARY KEY,
  organization_id  text NOT NULL,
  end_user_id      text NOT NULL,
  status           text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'action_required', 'completed', 'abandoned')),
  reason           text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  requested_by     text NOT NULL,
  fence_started_at timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE UNIQUE INDEX end_user_erasure_workflows_active_subject_key
  ON end_user_erasure_workflows (organization_id, end_user_id)
  WHERE status IN ('in_progress', 'action_required');

CREATE TABLE end_user_erasure_steps (
  operation_id        text NOT NULL REFERENCES end_user_erasure_workflows (operation_id) ON DELETE CASCADE,
  environment         text NOT NULL CHECK (environment IN ('production', 'sandbox', 'control_plane')),
  step_name           text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'unresolved', 'action_required', 'held')),
  attempts            integer NOT NULL DEFAULT 0,
  last_error_code     text,
  completion_evidence jsonb,
  cursor              jsonb,
  claim_token         bigint NOT NULL DEFAULT 0,
  claimed_by          text,
  lease_expires_at    timestamptz,
  not_before          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, environment, step_name)
);
CREATE INDEX end_user_erasure_steps_runnable_idx
  ON end_user_erasure_steps (environment, status, lease_expires_at);

ALTER TABLE idempotency_records ADD COLUMN end_user_id text;
-- squawk-ignore require-concurrent-index-creation -- transactional migration runner; new nullable column has no rows yet; approved: #2259
CREATE INDEX idempotency_records_subject_idx
  ON idempotency_records (organization_id, end_user_id)
  WHERE end_user_id IS NOT NULL;
```

- [ ] **Step 4:** Add the Prisma models (`@owner privacy`, `@@map` names as above) and `endUserId String? @map("end_user_id")` on `IdempotencyRecord`; run `bun run generate:prisma-contract`.
- [ ] **Step 5:** Run the spec; expect PASS. Run `bun run check:migrations`; expect PASS.
- [ ] **Step 6:** Commit `feat(privacy): add end-user erasure workflow schema (#2259)`.

### Task 3: Idempotency records the subject and exposes erasure

**Files:**

- Modify: `src/modules/idempotency/infrastructure/postgres-idempotency.repository.ts` (insert binds `$8 end_user_id`)
- Modify: `src/modules/idempotency/application/idempotency-repository.port.ts` (reserve input gains `endUserId?: string`)
- Modify: `src/modules/idempotency/application/idempotency-service.ts` (pass `endUserId: input.scope === 'gateway' ? input.actorId : undefined`)
- Create: `src/modules/idempotency/application/subject-erasure.port.ts`
- Create: `src/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure.ts`
- Create: `src/modules/idempotency/public/subject-erasure.ts`
- Test: `src/modules/idempotency/application/idempotency-service.spec.ts` (extend), `test/db/tenant-isolation/idempotency-subject-erasure.spec.ts`

**Produces:**

```ts
export interface IdempotencySubjectErasurePort {
  /** Rows still `pending` for the subject in this database. */
  countPending(subject: ErasureSubject): Promise<number>;
  /** Deletes at most `limit` subject rows; returns how many went. */
  eraseBatch(subject: ErasureSubject, limit: number): Promise<number>;
}
export interface ErasureSubject {
  readonly organizationId: string;
  readonly endUserId: string;
}
```

`eraseBatch` SQL (inside `organizationTransaction`):

```sql
DELETE FROM idempotency_records
WHERE ctid IN (
  SELECT ctid FROM idempotency_records
  WHERE organization_id = $1
    AND state <> 'pending'
    AND (end_user_id = $2
         OR metering_evidence ->> 'actorId' = $2
         OR response_body ->> 'end_user_id' = $2)
  LIMIT $3
)
```

- [ ] **Step 1:** Extend the service spec: a gateway-scope reservation passes `endUserId` equal to `actorId`; a management-scope one passes none. Run; FAIL.
- [ ] **Step 2:** Implement the pass-through and the `$8` bind; run; PASS.
- [ ] **Step 3:** Write the db spec: rows for subject A (pending, completed with each of the three subject markers), subject B same org, subject A in another org. `countPending(A)` = 1; `eraseBatch(A, 2)` deletes 2 then 1 then 0; B and other-org rows remain; the pending row survives. Run; FAIL.
- [ ] **Step 4:** Implement the repository and facade; run; PASS.
- [ ] **Step 5:** `bun run check:changed`; commit `feat(idempotency): record and erase the end-user subject (#2259)`.

### Task 4: Workflow domain rules

**Files:**

- Create: `src/modules/privacy/domain/end-user-erasure-steps.ts`
- Test: `src/modules/privacy/domain/end-user-erasure-steps.spec.ts`

**Produces:**

```ts
export type ErasureEnvironment = "production" | "sandbox" | "control_plane";
export type ErasureStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "unresolved"
  | "action_required"
  | "held";
export type WorkflowStatus =
  "in_progress" | "action_required" | "completed" | "abandoned";
export interface StepDefinition {
  readonly environment: ErasureEnvironment;
  readonly name: string;
  readonly after: readonly string[]; // same-environment predecessors
  readonly heldBy?: string; // control_plane step whose completion lifts the hold
}
export const END_USER_ERASURE_STEPS: readonly StepDefinition[];
export function runnableSteps(
  steps: readonly {
    environment: ErasureEnvironment;
    name: string;
    status: ErasureStepStatus;
  }[],
  environment: ErasureEnvironment
): readonly string[];
export function workflowStatusFor(
  statuses: readonly ErasureStepStatus[]
): WorkflowStatus;
```

Step graph (runtime = production and sandbox each):

```ts
const RUNTIME = ["production", "sandbox"] as const;
export const END_USER_ERASURE_STEPS: readonly StepDefinition[] = [
  ...RUNTIME.flatMap((environment) => [
    { environment, name: "drain", after: [] },
    { environment, name: "writing_chart_uploads", after: ["drain"] },
    { environment, name: "speaking_audio", after: ["drain"] },
    {
      environment,
      name: "speaking_grading_jobs",
      after: ["drain"],
      heldBy: "speaking_provider",
    },
    {
      environment,
      name: "speaking_result_ownership",
      after: ["speaking_grading_jobs"],
      heldBy: "speaking_provider",
    },
    { environment, name: "idempotency_records", after: ["drain"] },
    {
      environment,
      name: "usage_records",
      after: ["writing_chart_uploads", "speaking_audio", "idempotency_records"],
    },
  ]),
  // The Sandbox tier alone can read its assignments and holds the Writing Dev
  // credential (ADR-0244), so the Dev provider call is a Sandbox step.
  { environment: "sandbox", name: "writing_dev_provider", after: ["drain"] },
  {
    environment: "sandbox",
    name: "writing_practice_assignments",
    after: ["writing_dev_provider"],
    heldBy: "writing_provider",
  },
  { environment: "control_plane", name: "writing_provider", after: [] },
  { environment: "control_plane", name: "speaking_provider", after: [] },
  { environment: "control_plane", name: "logs", after: [] },
  { environment: "control_plane", name: "backups", after: [] },
];
```

Rules: a step is runnable when its status is `pending`/`running`(lease handled by repo)/`unresolved`, every `after` step is `completed`, and its `heldBy` step (if any) is `completed`. `workflowStatusFor`: all `completed` → `completed`; any `action_required`/`held`/`unresolved` with nothing runnable → `action_required`; otherwise `in_progress`. (`held` counts as unfinished: never `completed`.)

- [ ] **Step 1:** Write specs: drain-first ordering; jobs before ownership; holds keep jobs/ownership unrunnable until `speaking_provider` completes; usage last; workflow `completed` only when all completed; `held` + nothing runnable → `action_required`.
- [ ] **Step 2:** Run `bun run test -- src/modules/privacy/domain/end-user-erasure-steps.spec.ts`; FAIL.
- [ ] **Step 3:** Implement; PASS. Commit `feat(privacy): define end-user erasure step graph (#2259)`.

### Task 5: Workflow repository (control plane)

**Files:**

- Create: `src/modules/privacy/application/end-user-erasure.port.ts`
- Create: `src/modules/privacy/infrastructure/postgres-end-user-erasure.repository.ts`
- Test: `test/db/tenant-isolation/end-user-erasure-workflow.spec.ts`

**Produces:**

```ts
export interface EndUserErasureStore {
  start(input: {
    organizationId: string;
    endUserId: string;
    reason: string;
    requestedBy: string;
  }): Promise<{ operationId: string; created: boolean }>;
  isFenced(subject: ErasureSubject): Promise<boolean>;
  claim(
    environment: ErasureEnvironment,
    worker: string,
    limit: number
  ): Promise<readonly StepClaim[]>;
  record(claim: StepClaim, outcome: StepOutcome): Promise<boolean>;
  finalize(operationId: string): Promise<WorkflowStatus>;
  status(subject: ErasureSubject): Promise<EndUserErasureStatus | undefined>;
  resume(subject: ErasureSubject): Promise<boolean>; // unresolved/action_required → pending
  abandon(
    subject: ErasureSubject,
    actor: string,
    reason: string
  ): Promise<boolean>;
}
export interface StepClaim {
  readonly operationId: string;
  readonly environment: ErasureEnvironment;
  readonly stepName: string;
  readonly claimToken: string;
  readonly subject: ErasureSubject;
  readonly fenceStartedAt: Date;
  readonly cursor: unknown;
  readonly attempts: number;
}
export type StepOutcome =
  | { kind: "completed"; evidence: Record<string, unknown> }
  | { kind: "progress"; evidence: Record<string, unknown>; cursor?: unknown } // more batches
  | { kind: "unresolved"; errorCode: string; notBefore?: Date }
  | { kind: "action_required"; errorCode: string }
  | { kind: "held" };
```

`start` inserts the workflow (`eue_<ulid>`) and every step from `END_USER_ERASURE_STEPS` in one transaction; on the partial-unique conflict it returns the active operation with `created: false`. `claim` selects candidate steps of the environment whose workflow is `in_progress`/`action_required`, filters them with `runnableSteps` (pure), then claims with:

```sql
UPDATE end_user_erasure_steps
SET status = 'running', attempts = attempts + 1, claim_token = claim_token + 1,
    claimed_by = $4, lease_expires_at = now() + interval '60 seconds', updated_at = now()
WHERE operation_id = $1 AND environment = $2 AND step_name = $3
  AND status IN ('pending', 'running', 'unresolved', 'held')
  AND (lease_expires_at IS NULL OR lease_expires_at <= now())
  AND (not_before IS NULL OR not_before <= now())
RETURNING claim_token::text, cursor, attempts
```

`record` updates only `WHERE ... AND claim_token::text = $n AND status = 'running'` and maps outcomes: completed→`completed`, progress→`pending` with cursor, unresolved→`unresolved` + `not_before`, action_required→`action_required`, held→`held`; it then calls `finalize` in the same transaction. `finalize` derives the status with `workflowStatusFor` and sets `completed_at` when completed.

- [ ] **Step 1:** Write the db spec: start is idempotent per active subject; a second subject and another org get their own workflows; claim returns only drain steps first; a stale claim token cannot record; a crashed `running` step (lease forced into the past with SQL) is reclaimable; `not_before` defers a claim; finalize yields `completed` only when all steps complete; abandon releases the fence (`isFenced` false) and keeps the rows.
- [ ] **Step 2:** Run; FAIL. Implement; PASS.
- [ ] **Step 3:** Commit `feat(privacy): persist end-user erasure progress with database-clock leases (#2259)`.

### Task 6: Subject admission fence

**Files:**

- Modify: `src/common/errors/error-code.ts`, `src/common/errors/error-registry.ts` (`END_USER_ERASURE_IN_PROGRESS: 409`)
- Create: `src/modules/privacy/application/end-user-erasure-fence.port.ts` (`END_USER_ERASURE_FENCE` token, `isFenced`)
- Create: `src/modules/privacy/public/end-user-erasure-fence.ts`
- Create: `src/modules/privacy/privacy.module.ts` (provides the fence over the control-plane Prisma client; exported)
- Modify: `src/modules/identity/shared/presentation/user-identity/user-identity.guard.ts` (after identity resolves, `if (await fence.isFenced(...)) throw endUserErasureInProgress()`)
- Modify: `src/app.module.ts` (import `PrivacyModule`) and the identity module wiring that builds the guard
- Test: `src/modules/identity/shared/presentation/user-identity/user-identity.guard.spec.ts` (extend)

- [ ] **Step 1:** Extend the guard spec: a fenced subject is refused with `END_USER_ERASURE_IN_PROGRESS` before metering evidence is attached; another End-User ID passes; a fence read failure surfaces as `DATABASE_UNAVAILABLE` (fail closed). Run; FAIL.
- [ ] **Step 2:** Implement code, registry and guard change; PASS. Regenerate `openapi.json` with `bun run generate:openapi` if the error catalog check requires it.
- [ ] **Step 3:** `bun run check:changed`; commit `feat(privacy): refuse requests for an end user under erasure (#2259)`.

### Task 7: Batched local store steps

**Files:**

- Modify: Speaking jobs/ownership ports and repositories: `eraseByEndUser(input, limit)` deleting via `ctid IN (SELECT ... LIMIT $3)`; `EraseSpeakingGradingJobs`/`EraseSpeakingResultOwnership` pass `limit`.
- Create: `src/modules/writing/chart-uploads/...` unchanged; reuse `EraseWritingChartUploads` (already bounded by pending semantics; add `limit` to `erasureCandidates`).
- Create: `src/modules/writing/public/practice-assignment-erasure.ts` + repository method `eraseAssignmentsBatch(subject, limit)` and `listUpstreams(subject)` (`use_dev` values).
- Create: `src/modules/metering/public/usage-actor-anonymization.ts` + repository `anonymizeActorBatch(subject, limit)`:

```sql
UPDATE usage_records SET actor_id = NULL
WHERE ctid IN (SELECT ctid FROM usage_records
               WHERE organization_id = $1 AND actor_id = $2 LIMIT $3)
```

- Create: `src/modules/speaking/audio/application/erase-speaking-audio.ts` and repository methods: candidates = intents and assets for the subject (limit); an intent is pending while `status = 'open' AND expires_at + 5 min > now` or while its publication lease is live; delete object first (treat absent as deleted), then row.
- Tests: unit specs beside each application file; `test/db/speaking/speaking-audio-erasure.spec.ts`, `test/db/billing/usage-actor-anonymization.spec.ts` (billing totals per Organization unchanged), extend existing Speaking erasure db specs for the limit.

- [ ] **Step 1–3 per store:** failing spec → implement → pass, with other Organization/End-User rows proven intact.
- [ ] **Step 4:** Commit per store: `feat(speaking): erase an end user's audio in bounded batches (#2259)`, `feat(metering): anonymize an end user's usage actor (#2259)`, `feat(writing): erase practice assignments for an end user (#2259)`, `refactor(speaking): bound subject erasure batches (#2259)`.

### Task 8: Writing provider erasure client

**Files:**

- Create: `src/cli/clients/writing/writing-privacy-erasure-client.ts`
- Test: `src/cli/clients/writing/writing-privacy-erasure-client.spec.ts`

**Produces:**

```ts
export type WritingErasureOutcome =
  | { kind: "completed"; status: number }
  | { kind: "retry"; status: number; retryAfterMs: number }
  | {
      kind: "action_required";
      errorCode:
        | "erasure_disabled"
        | "unauthorized"
        | "not_configured"
        | "unexpected_status";
    };
export async function eraseWritingSubject(
  target: { url: string; token: string | undefined },
  subject: ErasureSubject,
  fetchImpl?: typeof fetch
): Promise<WritingErasureOutcome>;
```

Request: `DELETE {url}/v1/privacy/user-data` with `Authorization: Bearer <token>`, `X-AIHUB-Organization-Id`, `X-AIHUB-User-Id`, 15 s timeout. `2xx` → completed; `503` with `retryable: true` → retry using `Retry-After` (default 60 s); `503 erasure_disabled`, `401` → action_required; missing token → `not_configured`; network/timeout → retry 60 s. Never log the token or bodies.

- [ ] **Step 1:** Specs for each response class with a fake `fetch`. FAIL → implement → PASS. Commit `feat(cli): call the Writing privacy erasure endpoint (#2259)`.

### Task 9: Sweep service, CLI commands and host job

**Files:**

- Create: `src/modules/privacy/application/run-end-user-erasure-sweep.ts` (claims up to N steps for the environment, dispatches each to its step executor, records outcome)
- Create: `src/modules/privacy/application/end-user-erasure-step-executors.ts` (map step name → executor using ports; drain uses `fenceStartedAt + 60 s` and `countPending`)
- Create: `src/cli/commands/privacy/end-user-erasure.ts` (start/status/resume/abandon handlers) and `src/cli/sweeps/end-user-erasure-sweep.ts`
- Create: `src/cli/clients/operator/operator-end-user-erasure-client.ts` (control-plane + runtime Prisma clients, storage clients)
- Modify: `scripts/cli/cli.mjs` (descriptors, `CONTROL_PLANE_COMMANDS` membership, dispatch, usage text), `scripts/ops/host-jobs/host-scheduled-job.sh` (`end-user-erase-sweep` job), `ops/host-jobs/aihub.crontab` (`1-59/5 * * * *`, offset so no start minute is shared)
- Tests: unit spec for the sweep with in-memory ports (step order, held steps, retry `not_before`, stale record ignored); CLI specs for each command.

- [ ] **Step 1:** Sweep spec FAIL → implement → PASS.
- [ ] **Step 2:** CLI specs FAIL → implement → PASS (start requires `--reviewed true` and an existing active Organization; status prints coarse state and per-step rows; abandon requires `--reason`).
- [ ] **Step 3:** `bun run check:changed`; commit `feat(privacy): run end-user erasure from the Operator CLI and host sweep (#2259)`.

### Task 10: End-to-end proof across both databases

**Files:**

- Create: `test/db/tenant-isolation/end-user-erasure.spec.ts`

- [ ] **Step 1:** Seed in Production and Sandbox test databases: subject A and B in org 1, subject A in org 2, rows in every store; fake object storage and a fake Writing client.
- [ ] **Step 2:** Assert: start fences A only; sweeps for both environments and control plane converge; A's rows are gone (usage rows kept with `actor_id` NULL), B and org 2 intact; Speaking jobs/ownership stay `held` and the workflow ends `action_required` with `no_provider_contract`; a crash simulated between a batch and `record` resumes without double effects; a late Speaking worker completion after jobs erasure creates no ownership row; an unavailable store leaves its step `unresolved`.
- [ ] **Step 3:** Commit `test(privacy): prove end-user erasure across both databases (#2259)`.

### Task 11: Documentation and verification

**Files:**

- Modify: `docs/privacy/personal-data-inventory.md` (A5, A6, Writing practice sessions: procedure is now the workflow)
- Create: `docs/operations/end-user-erasure.md` (runbook: start, status, resume, abandon, Writing credential settings)
- Modify: `CONTEXT.md` only if a glossary term changed (none expected)

- [ ] **Step 1:** Update docs; `bun run check:changed`.
- [ ] **Step 2:** `bun run verify`; fix failures at their root.
- [ ] **Step 3:** Commit `docs(privacy): document the end-user erasure workflow (#2259)`.
