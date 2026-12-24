import type { PrismaClient } from '@prisma-client/client';
import { ulid } from 'ulid';

import { internalError } from '@/common/errors/app-error';
import {
  type OrganizationTransactionClient,
  isRowlessWrite,
  postgresError,
  recordSecurityJournalEntry,
  runGuardedTransaction,
} from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import { mergeEvidence } from '@/modules/privacy/application/end-user-erasure-batch-evidence';
import type {
  EndUserErasureStatus,
  EndUserErasureStore,
  StepClaim,
  StepOutcome,
} from '@/modules/privacy/application/end-user-erasure.port';
import {
  END_USER_ERASURE_STEPS,
  type ErasureEnvironment,
  type ErasureStepStatus,
  HELD_BY,
  STEP_PREREQUISITES,
  type WorkflowStatus,
  runnableSteps,
  workflowStatusFor,
} from '@/modules/privacy/domain/end-user-erasure-steps';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import { outcomeMapping } from './end-user-erasure-evidence';
import { markHeldSteps } from './end-user-erasure-held-steps';
import type {
  ClaimRow,
  StatusStepRow,
  StatusWorkflowRow,
} from './end-user-erasure-rows';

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
      await recordSecurityJournalEntry(transaction, {
        act: 'customer_end_user.erasure_started',
        organizationId: input.organizationId,
        state: { endUserId: input.endUserId, operationId },
      });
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

  async now(): Promise<Date> {
    const [row] = await queryRows<{ now: Date }>(
      this.client,
      'SELECT now() AS now',
      [],
    );
    if (row === undefined) {
      throw internalError('Postgres now() returned no row');
    }
    return row.now;
  }

  async claim(
    environment: ErasureEnvironment,
    worker: string,
    limit: number,
  ): Promise<readonly StepClaim[]> {
    return erasureTransaction(this.client, async (transaction) => {
      await markHeldSteps(transaction, environment);
      const operations = await queryRows<{ operation_id: string }>(
        transaction,
        `SELECT operation_id FROM end_user_erasure_workflows AS workflow
         WHERE workflow.status IN ${FENCED_STATUSES}
           AND EXISTS (
             SELECT 1 FROM end_user_erasure_steps AS step
             WHERE step.operation_id = workflow.operation_id
               AND step.environment = $2
               AND (step.lease_expires_at IS NULL OR step.lease_expires_at <= now())
               AND (step.not_before IS NULL OR step.not_before <= now())
               AND (
                step.status IN ('pending', 'running', 'unresolved', 'held')
                AND (
                  NOT ($3::jsonb ? step.step_name)
                  OR EXISTS (
                    SELECT 1 FROM end_user_erasure_steps AS holder
                    WHERE holder.operation_id = step.operation_id
                      AND holder.environment = 'control_plane'
                      AND holder.step_name = ($3::jsonb ->> step.step_name)
                      AND holder.status = 'completed'
                  )
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements_text(
                    COALESCE($4::jsonb -> $2 -> step.step_name, '[]'::jsonb)
                  ) AS prerequisite(name)
                  WHERE NOT EXISTS (
                    SELECT 1 FROM end_user_erasure_steps AS earlier
                    WHERE earlier.operation_id = step.operation_id
                      AND earlier.step_name = prerequisite.name
                      AND earlier.environment = step.environment
                      AND earlier.status = 'completed'
                  )
                )
             )
           )
         ORDER BY workflow.created_at, workflow.operation_id
         LIMIT $1`,
        [
          limit,
          environment,
          JSON.stringify(HELD_BY),
          JSON.stringify(STEP_PREREQUISITES),
        ],
      );
      const claims: StepClaim[] = [];
      for (const { operation_id: operationId } of operations) {
        if (claims.length >= limit) break;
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
      const mapped = outcomeMapping(outcome);
      const evidence = mergeEvidence(
        current.completion_evidence,
        mapped.evidence,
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
          mapped.status,
          mapped.errorCode,
          JSON.stringify(evidence),
          outcome.kind === 'progress' && outcome.cursor !== undefined
            ? JSON.stringify(outcome.cursor)
            : null,
          outcome.kind === 'unresolved' || outcome.kind === 'held'
            ? (outcome.notBefore ?? null)
            : null,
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
    const [workflow] = await queryRows<StatusWorkflowRow>(
      this.client,
      `SELECT operation_id, organization_id, end_user_id, status,
              created_at, updated_at, completed_at
       FROM end_user_erasure_workflows
       WHERE organization_id = $1 AND end_user_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [subject.organizationId, subject.endUserId],
    );
    if (workflow === undefined) return undefined;
    const steps = await queryRows<StatusStepRow>(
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
    return erasureTransaction(this.client, async (transaction) => {
      const rows = await queryRows<{ operation_id: string }>(
        transaction,
        `UPDATE end_user_erasure_workflows
         SET status = 'abandoned', updated_at = now(), completed_at = NULL,
             abandon_actor = $3, abandon_reason = $4
         WHERE organization_id = $1 AND end_user_id = $2
           AND status IN ${FENCED_STATUSES}
         RETURNING operation_id`,
        [subject.organizationId, subject.endUserId, actor, reason],
      );
      const abandoned = rows[0];
      if (abandoned !== undefined) {
        await recordSecurityJournalEntry(transaction, {
          act: 'customer_end_user.erasure_abandoned',
          organizationId: subject.organizationId,
          state: {
            endUserId: subject.endUserId,
            operationId: abandoned.operation_id,
          },
        });
      }
      // Retries stop with the fence; unresolved rows and their evidence stay
      // for the operator who later restarts the subject (#2259, ADR-0231).
      return abandoned !== undefined;
    });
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
