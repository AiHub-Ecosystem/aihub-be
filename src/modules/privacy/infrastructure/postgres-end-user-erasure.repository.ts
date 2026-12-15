import type { PrismaClient } from '@prisma-client/client';
import { ulid } from 'ulid';

import { internalError } from '@/common/errors/app-error';
import {
  type OrganizationTransactionClient,
  isRowlessWrite,
  postgresError,
  runGuardedTransaction,
} from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import type {
  EndUserErasureStatus,
  EndUserErasureStore,
  ErasureSubject,
  StepClaim,
  StepOutcome,
} from '@/modules/privacy/application/end-user-erasure.port';
import {
  END_USER_ERASURE_STEPS,
  type ErasureEnvironment,
  type ErasureStepStatus,
  type WorkflowStatus,
  runnableSteps,
  workflowStatusFor,
} from '@/modules/privacy/domain/end-user-erasure-steps';

const LEASE_SECONDS = 60;

type ErasureSqlClient = PrismaClient | OrganizationTransactionClient;

async function queryRows<T extends object = Record<string, unknown>>(
  client: ErasureSqlClient,
  text: string,
  values: readonly unknown[],
): Promise<readonly T[]> {
  try {
    if (!isRowlessWrite(text)) {
      return await client // arch-check: shared wrapper binds values separately
        .$queryRawUnsafe<readonly T[]>(text, ...values);
    }
    await client // arch-check: shared wrapper binds values separately
      .$executeRawUnsafe(text, ...values);
    return [];
  } catch (error) {
    throw postgresError(error);
  }
}

async function erasureTransaction<T>(
  client: PrismaClient,
  callback: (transaction: OrganizationTransactionClient) => Promise<T>,
): Promise<T> {
  return client
    .$transaction(
      async (transaction) =>
        runGuardedTransaction(transaction, callback, {
          expired: () =>
            internalError('Erasure transaction is no longer active'),
          mapFailure: postgresError,
        }),
      CONTROL_PLANE_TRANSACTION_OPTIONS,
    )
    .catch((error: unknown) => {
      throw postgresError(error);
    });
}

/**
 * A non-terminal workflow is the subject's admission fence in both tiers
 * (#2259 D2). `action_required` keeps the fence: the subject is still
 * mid-erasure.
 */
const FENCED_STATUSES = "('in_progress', 'action_required')";

interface ClaimRow {
  readonly operation_id: string;
  readonly environment: ErasureEnvironment;
  readonly step_name: string;
  readonly claim_token: string;
  readonly cursor: unknown;
  readonly attempts: number;
  readonly organization_id: string;
  readonly end_user_id: string;
  readonly fence_started_at: Date;
}

export class PostgresEndUserErasureRepository implements EndUserErasureStore {
  constructor(private readonly client: PrismaClient) {}

  async start(
    input: Parameters<EndUserErasureStore['start']>[0],
  ): Promise<{ readonly operationId: string; readonly created: boolean }> {
    return erasureTransaction(this.client, async (transaction) => {
      const subject = {
        organizationId: input.organizationId,
        endUserId: input.endUserId,
      };
      const active = await this.activeOperation(transaction, subject);
      if (active !== undefined) return { operationId: active, created: false };

      const operationId = `eue_${ulid()}`;
      await queryRows(
        transaction,
        `INSERT INTO end_user_erasure_workflows
           (operation_id, organization_id, end_user_id, status, reason, requested_by)
         VALUES ($1, $2, $3, 'in_progress', $4, $5)
         ON CONFLICT (organization_id, end_user_id)
           WHERE status IN ${FENCED_STATUSES} DO NOTHING`,
        [
          operationId,
          input.organizationId,
          input.endUserId,
          input.reason,
          input.requestedBy,
        ],
      );
      const inserted = await this.activeOperation(transaction, subject);
      if (inserted === undefined) {
        throw internalError('End-user erasure workflow is unavailable');
      }
      if (inserted !== operationId) {
        return { operationId: inserted, created: false };
      }

      await queryRows(
        transaction,
        `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
         SELECT $1, environment, step_name
         FROM unnest($2::text[], $3::text[]) AS step(environment, step_name)
         ON CONFLICT (operation_id, environment, step_name) DO NOTHING`,
        [
          operationId,
          END_USER_ERASURE_STEPS.map((step) => step.environment),
          END_USER_ERASURE_STEPS.map((step) => step.name),
        ],
      );
      return { operationId, created: true };
    });
  }

  async isFenced(subject: ErasureSubject): Promise<boolean> {
    const rows = await queryRows<{ fenced: boolean }>(
      this.client,
      `SELECT EXISTS (
         SELECT 1 FROM end_user_erasure_workflows
         WHERE organization_id = $1 AND end_user_id = $2
           AND status IN ${FENCED_STATUSES}
       ) AS fenced`,
      [subject.organizationId, subject.endUserId],
    );
    return rows[0]?.fenced ?? false;
  }

  async activeOrganizationExists(organizationId: string): Promise<boolean> {
    const rows = await queryRows<{ active: boolean }>(
      this.client,
      `SELECT EXISTS (
         SELECT 1 FROM organizations WHERE id = $1 AND status = 'active'
       ) AS active`,
      [organizationId],
    );
    return rows[0]?.active ?? false;
  }

  async now(): Promise<Date> {
    const rows = await queryRows<{ now: Date }>(
      this.client,
      'SELECT now() AS now',
      [],
    );
    return rows[0]?.now ?? new Date();
  }

  async claim(
    environment: ErasureEnvironment,
    worker: string,
    limit: number,
  ): Promise<readonly StepClaim[]> {
    return erasureTransaction(this.client, async (transaction) => {
      const operations = await queryRows<{ operation_id: string }>(
        transaction,
        `SELECT operation_id FROM end_user_erasure_workflows
         WHERE status IN ${FENCED_STATUSES}
         ORDER BY created_at, operation_id`,
        [],
      );
      const claims: StepClaim[] = [];
      for (const { operation_id: operationId } of operations) {
        if (claims.length >= limit) break;
        const candidates = await this.candidates(
          transaction,
          environment,
          operationId,
        );
        await this.markHeldBlockedSteps(
          transaction,
          environment,
          operationId,
          candidates,
        );
        const runnable = runnableSteps(
          await this.candidates(transaction, environment, operationId),
          environment,
        );
        for (const stepName of runnable) {
          if (claims.length >= limit) break;
          const rows = await queryRows<ClaimRow>(
            transaction,
            `UPDATE end_user_erasure_steps AS step
           SET status = 'running', attempts = step.attempts + 1,
               claim_token = step.claim_token + 1, claimed_by = $1,
               lease_expires_at = now() + interval '${LEASE_SECONDS} seconds',
               updated_at = now()
           FROM end_user_erasure_workflows AS workflow
           WHERE step.operation_id = workflow.operation_id
             AND step.operation_id = $4
             AND step.environment = $2 AND step.step_name = $3
             AND workflow.status IN ${FENCED_STATUSES}
             AND step.status IN ('pending', 'running', 'unresolved', 'held')
             AND (step.lease_expires_at IS NULL OR step.lease_expires_at <= now())
             AND (step.not_before IS NULL OR step.not_before <= now())
           RETURNING step.operation_id, step.environment, step.step_name,
                     step.claim_token::text, step.cursor, step.attempts,
                     workflow.organization_id, workflow.end_user_id,
                     workflow.fence_started_at`,
            [worker, environment, stepName, operationId],
          );
          const claimed = rows[0];
          if (claimed === undefined) continue;
          claims.push({
            operationId: claimed.operation_id,
            environment: claimed.environment,
            stepName: claimed.step_name,
            claimToken: claimed.claim_token,
            subject: {
              organizationId: claimed.organization_id,
              endUserId: claimed.end_user_id,
            },
            fenceStartedAt: claimed.fence_started_at,
            cursor: claimed.cursor,
            attempts: claimed.attempts,
          });
        }
      }
      return claims;
    });
  }

  async record(claim: StepClaim, outcome: StepOutcome): Promise<boolean> {
    return erasureTransaction(this.client, async (transaction) => {
      const [current] = await queryRows<{ completion_evidence: unknown }>(
        transaction,
        `SELECT completion_evidence FROM end_user_erasure_steps
         WHERE operation_id = $1 AND environment = $2 AND step_name = $3
           AND claim_token::text = $4 AND status = 'running'
         FOR UPDATE`,
        [
          claim.operationId,
          claim.environment,
          claim.stepName,
          claim.claimToken,
        ],
      );
      if (current === undefined) return false;
      const evidence = mergeEvidence(
        current.completion_evidence,
        outcomeEvidence(outcome),
      );
      const rows = await queryRows<{ step_name: string }>(
        transaction,
        `UPDATE end_user_erasure_steps
         SET status = $5::text, last_error_code = $6::text,
             completion_evidence = $7::jsonb,
             cursor = COALESCE($8::jsonb, cursor),
             not_before = $9::timestamptz, claimed_by = NULL,
             lease_expires_at = NULL, updated_at = now()
         WHERE operation_id = $1 AND environment = $2 AND step_name = $3
           AND claim_token::text = $4 AND status = 'running'
         RETURNING step_name`,
        [
          claim.operationId,
          claim.environment,
          claim.stepName,
          claim.claimToken,
          outcomeStatus(outcome),
          outcomeErrorCode(outcome),
          JSON.stringify(evidence),
          outcome.kind === 'progress' && outcome.cursor !== undefined
            ? JSON.stringify(outcome.cursor)
            : null,
          outcome.kind === 'unresolved' ? (outcome.notBefore ?? null) : null,
        ],
      );
      if (rows.length === 0) return false;
      await this.finalizeIn(transaction, claim.operationId);
      return true;
    });
  }

  async finalize(operationId: string): Promise<WorkflowStatus> {
    return erasureTransaction(this.client, async (transaction) =>
      this.finalizeIn(transaction, operationId),
    );
  }

  async status(
    subject: ErasureSubject,
  ): Promise<EndUserErasureStatus | undefined> {
    const [workflow] = await queryRows<{
      operation_id: string;
      organization_id: string;
      end_user_id: string;
      status: WorkflowStatus;
      created_at: Date;
      updated_at: Date;
      completed_at: Date | null;
    }>(
      this.client,
      `SELECT operation_id, organization_id, end_user_id, status,
              created_at, updated_at, completed_at
       FROM end_user_erasure_workflows
       WHERE organization_id = $1 AND end_user_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [subject.organizationId, subject.endUserId],
    );
    if (workflow === undefined) return undefined;
    const steps = await queryRows<{
      environment: ErasureEnvironment;
      step_name: string;
      status: ErasureStepStatus;
      attempts: number;
      last_error_code: string | null;
      completion_evidence: unknown;
      updated_at: Date;
    }>(
      this.client,
      `SELECT environment, step_name, status, attempts, last_error_code,
              completion_evidence, updated_at
       FROM end_user_erasure_steps WHERE operation_id = $1
       ORDER BY environment, step_name`,
      [workflow.operation_id],
    );
    return {
      operationId: workflow.operation_id,
      organizationId: workflow.organization_id,
      endUserId: workflow.end_user_id,
      status: workflow.status,
      createdAt: workflow.created_at,
      updatedAt: workflow.updated_at,
      completedAt: workflow.completed_at,
      steps: steps.map((step) => ({
        environment: step.environment,
        stepName: step.step_name,
        status: step.status,
        attempts: step.attempts,
        lastErrorCode: step.last_error_code,
        evidence: step.completion_evidence,
        updatedAt: step.updated_at,
      })),
    };
  }

  async resume(
    subject: ErasureSubject,
    actor: string,
    reason: string,
  ): Promise<boolean> {
    return erasureTransaction(this.client, async (transaction) => {
      const rows = await queryRows<{ step_name: string }>(
        transaction,
        `UPDATE end_user_erasure_steps AS step
         SET status = 'pending', last_error_code = NULL, not_before = NULL,
             claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
         FROM end_user_erasure_workflows AS workflow
         WHERE step.operation_id = workflow.operation_id
           AND workflow.organization_id = $1 AND workflow.end_user_id = $2
           AND workflow.status IN ${FENCED_STATUSES}
           AND step.status IN ('unresolved', 'action_required')
         RETURNING step.step_name`,
        [subject.organizationId, subject.endUserId],
      );
      if (rows.length === 0) return false;
      await queryRows(
        transaction,
        `UPDATE end_user_erasure_workflows
         SET status = 'in_progress', resume_actor = $3, resume_reason = $4,
             updated_at = now()
         WHERE organization_id = $1 AND end_user_id = $2
           AND status IN ${FENCED_STATUSES}`,
        [subject.organizationId, subject.endUserId, actor, reason],
      );
      return true;
    });
  }

  async abandon(
    subject: ErasureSubject,
    actor: string,
    reason: string,
  ): Promise<boolean> {
    const rows = await queryRows<{ operation_id: string }>(
      this.client,
      `UPDATE end_user_erasure_workflows
       SET status = 'abandoned', updated_at = now(), completed_at = NULL,
           abandon_actor = $3, abandon_reason = $4
       WHERE organization_id = $1 AND end_user_id = $2
         AND status IN ${FENCED_STATUSES}
       RETURNING operation_id`,
      [subject.organizationId, subject.endUserId, actor, reason],
    );
    // Retries stop with the fence; unresolved rows and their evidence stay
    // for the operator who later restarts the subject (#2259, ADR-0231).
    return rows.length > 0;
  }

  private async activeOperation(
    client: ErasureSqlClient,
    subject: ErasureSubject,
  ): Promise<string | undefined> {
    const rows = await queryRows<{ operation_id: string }>(
      client,
      `SELECT operation_id FROM end_user_erasure_workflows
       WHERE organization_id = $1 AND end_user_id = $2
         AND status IN ${FENCED_STATUSES}
       LIMIT 1`,
      [subject.organizationId, subject.endUserId],
    );
    return rows[0]?.operation_id;
  }

  private async markHeldBlockedSteps(
    client: ErasureSqlClient,
    environment: ErasureEnvironment,
    operationId: string,
    candidates: readonly { name: string; status: ErasureStepStatus }[],
  ): Promise<void> {
    const completed = new Set(
      candidates
        .filter((step) => step.status === 'completed')
        .map((step) => step.name),
    );
    const blocked = END_USER_ERASURE_STEPS.filter(
      (definition) =>
        definition.environment === environment &&
        definition.heldBy !== undefined &&
        !completed.has(definition.heldBy) &&
        candidates.some(
          (step) => step.name === definition.name && step.status === 'pending',
        ),
    ).map((definition) => definition.name);
    if (blocked.length === 0) return;
    await queryRows(
      client,
      `UPDATE end_user_erasure_steps SET status = 'held', updated_at = now()
        WHERE operation_id = $1 AND environment = $2
          AND step_name = ANY($3::text[]) AND status = 'pending'`,
      [operationId, environment, blocked],
    );
  }
  private async candidates(
    client: ErasureSqlClient,
    environment: ErasureEnvironment,
    operationId: string,
  ): Promise<
    readonly {
      environment: ErasureEnvironment;
      name: string;
      status: ErasureStepStatus;
    }[]
  > {
    const rows = await queryRows<{
      environment: ErasureEnvironment;
      step_name: string;
      status: ErasureStepStatus;
    }>(
      client,
      `SELECT step.environment, step.step_name, step.status
       FROM end_user_erasure_steps AS step
       JOIN end_user_erasure_workflows AS workflow
         ON workflow.operation_id = step.operation_id
       WHERE step.operation_id = $2
         AND (step.environment = $1 OR step.environment = 'control_plane')
         AND workflow.status IN ${FENCED_STATUSES}
         AND (step.lease_expires_at IS NULL OR step.lease_expires_at <= now())
         AND (step.not_before IS NULL OR step.not_before <= now())`,
      [environment, operationId],
    );
    return rows.map((row) => ({
      environment: row.environment,
      name: row.step_name,
      status: row.status,
    }));
  }

  private async finalizeIn(
    transaction: OrganizationTransactionClient,
    operationId: string,
  ): Promise<WorkflowStatus> {
    const statuses = await queryRows<{ status: ErasureStepStatus }>(
      transaction,
      'SELECT status FROM end_user_erasure_steps WHERE operation_id = $1',
      [operationId],
    );
    const status = workflowStatusFor(statuses.map((row) => row.status));
    await queryRows(
      transaction,
      `UPDATE end_user_erasure_workflows
       SET status = CASE WHEN status = 'abandoned' THEN status ELSE $2 END,
           completed_at = CASE WHEN $2 = 'completed'
             THEN COALESCE(completed_at, now()) ELSE NULL END,
           updated_at = now()
       WHERE operation_id = $1 AND status <> 'abandoned'`,
      [operationId, status],
    );
    return status;
  }
}

function outcomeStatus(outcome: StepOutcome): ErasureStepStatus {
  switch (outcome.kind) {
    case 'completed':
      return 'completed';
    case 'progress':
      return 'pending';
    case 'unresolved':
      return 'unresolved';
    case 'action_required':
      return 'action_required';
    case 'held':
      return 'held';
    default: {
      const never: never = outcome;
      throw internalError(`Unknown erasure outcome ${String(never)}`);
    }
  }
}

function outcomeErrorCode(outcome: StepOutcome): string | null {
  return outcome.kind === 'unresolved' || outcome.kind === 'action_required'
    ? outcome.errorCode
    : null;
}

function outcomeEvidence(outcome: StepOutcome): Record<string, unknown> {
  return outcome.kind === 'completed' || outcome.kind === 'progress'
    ? outcome.evidence
    : {};
}

/** Keeps per-batch counts and the latest non-count reason across claims (D6). */
function mergeEvidence(
  previous: unknown,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> =
    typeof previous === 'object' &&
    previous !== null &&
    !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(next)) {
    const prior = merged[key];
    merged[key] =
      typeof value === 'number' && typeof prior === 'number'
        ? prior + value
        : value;
  }
  return merged;
}
