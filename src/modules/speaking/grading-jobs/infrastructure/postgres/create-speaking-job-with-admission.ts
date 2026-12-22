import { IDEMPOTENCY_RETENTION_MS } from '@/modules/idempotency/public/idempotency-key';
import type { QuotaCounterPort } from '@/modules/metering/public/quota-counter';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import type {
  SpeakingGradingJobAdmission,
  SpeakingGradingJobAdmissionRelease,
  SpeakingGradingJobCreationOutcome,
  SpeakingGradingJobRepositoryPort,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import { insertSpeakingGradingJob } from '@/modules/speaking/grading-jobs/infrastructure/postgres/insert-speaking-grading-job';
import { selectSpeakingJobBacklog } from '@/modules/speaking/grading-jobs/infrastructure/postgres/select-speaking-job-backlog';
import {
  clearExpiredKeyedJobs,
  countInFlight,
  isKeyUniquenessViolation,
  requireMatchingKeyedJob,
  selectKeyedJob,
} from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-row';
import { throwStoreUnavailable } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-store-errors';
import type { Prisma, PrismaClient } from '@prisma-client/client';

async function withOrganizationTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  callback: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await organizationTransaction(client, organizationId, callback);
  } catch (error) {
    throwStoreUnavailable(error);
  }
}

const SPEAKING_ADMISSION_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/**
 * Gives back what admission spent outside Postgres, on every path where the
 * job row did not commit (holding order: spend, then commit, then compensate).
 * A failed release is swallowed: the caller must see why it was refused.
 */
async function releaseAdmission(
  release: SpeakingGradingJobAdmissionRelease | undefined,
): Promise<void> {
  try {
    await release?.();
  } catch {
    // A compensation failure cannot replace the reason the submission was refused.
  }
}

export async function createSpeakingJobWithAdmission(
  client: PrismaClient,
  input: Parameters<SpeakingGradingJobRepositoryPort['createWithAdmission']>[0],
  quotaCounter: Pick<QuotaCounterPort, 'read'>,
): Promise<SpeakingGradingJobCreationOutcome> {
  const unexpiredSince = new Date(
    input.job.createdAt.getTime() - IDEMPOTENCY_RETENTION_MS,
  );
  if (input.job.idempotencyKey !== undefined) {
    const idempotencyKey = input.job.idempotencyKey;
    const keyed = {
      organizationId: input.job.organizationId,
      environment: input.job.environment,
      endUserId: input.job.endUserId,
      idempotencyKey,
    };
    const existing = await withOrganizationTransaction(
      client,
      keyed.organizationId,
      async (transaction) =>
        requireMatchingKeyedJob(
          await selectKeyedJob(transaction, { ...keyed, unexpiredSince }),
          input.job,
        ),
    );
    if (existing !== undefined) {
      return { created: false, existingJobId: existing.jobId };
    }
    await withOrganizationTransaction(
      client,
      keyed.organizationId,
      async (transaction) =>
        clearExpiredKeyedJobs(transaction, {
          ...keyed,
          expiredBefore: unexpiredSince,
        }),
    );
  }

  const earlyBacklog = await withOrganizationTransaction(
    client,
    input.job.organizationId,
    async (transaction) => selectSpeakingJobBacklog(transaction, input.job),
  );
  const earlyRefusal = input.backlogRefusal(earlyBacklog);
  if (earlyRefusal !== undefined) {
    const admission = await input.admit(null, true);
    if (!admission.admitted)
      return { created: false, existingJobId: input.job.jobId };
    throw earlyRefusal;
  }
  // Graded admission runs with no transaction or advisory lock open. Lua
  // receives the full quota; the authoritative check follows under the lock.
  let admission: SpeakingGradingJobAdmission;
  try {
    admission = await input.admit(input.monthlyQuota);
  } catch (error) {
    throwStoreUnavailable(error);
  }
  if (!admission.admitted) {
    return { created: false, existingJobId: input.job.jobId };
  }

  // Held outside the transaction: a commit failure can be reported after the
  // callback settled, so compensation works from either side and runs once.
  let admissionRelease = admission.release;
  const compensate = async (): Promise<void> => {
    const release = admissionRelease;
    admissionRelease = undefined;
    await releaseAdmission(release);
  };
  try {
    const outcome = await organizationTransaction(
      client,
      input.job.organizationId,
      async (transaction): Promise<SpeakingGradingJobCreationOutcome> => {
        // Every new writer in an Environment shares this serialization point.
        await transaction.$executeRawUnsafe(
          SPEAKING_ADMISSION_LOCK_SQL,
          `speaking-grading-backlog:${input.job.environment}`,
        );
        // Serialization point: one lock per Organization, not per month,
        // serializes the authoritative in-flight count with the job insert.
        // Reservations carry over a month boundary, so admissions on either
        // side of it must serialize here.
        await transaction.$executeRawUnsafe(
          SPEAKING_ADMISSION_LOCK_SQL,
          `speaking-grading-quota:${input.job.organizationId}`,
        );
        if (input.job.idempotencyKey !== undefined) {
          const existing = requireMatchingKeyedJob(
            await selectKeyedJob(transaction, {
              ...input.job,
              idempotencyKey: input.job.idempotencyKey,
              unexpiredSince,
            }),
            input.job,
          );
          if (existing !== undefined)
            return { created: false, existingJobId: existing.jobId };
        }
        const backlog = await selectSpeakingJobBacklog(transaction, input.job);
        const refusal = input.backlogRefusal(backlog);
        if (refusal !== undefined) throw refusal;
        if (input.monthlyQuota !== null) {
          // Settlement takes this same Organization lock around Metering.
          // Lua gets the full quota to avoid false refusals; this locked
          // counter-plus-reservation check is authoritative.
          const inFlight = await countInFlight(transaction, {
            organizationId: input.job.organizationId,
            environment: input.job.environment,
          });
          // The counter can be unreadable while admission has already let the
          // request through as `quota_unverified` (degraded-mode matrix,
          // ADR-0116). That is a fail-open decision, so an unreadable counter
          // must not turn it into a 500 here: skip the numeric half of the
          // check and keep the reservation count authoritative.
          let monthlyUsage: number | undefined;
          try {
            monthlyUsage = await quotaCounter.read({
              organizationId: input.job.organizationId,
              occurredAt: input.job.createdAt,
            });
          } catch {
            monthlyUsage = undefined;
          }
          if (
            monthlyUsage !== undefined &&
            !input.hasQuotaRoom(inFlight, monthlyUsage)
          ) {
            return {
              created: false,
              existingJobId: input.job.jobId,
              inFlightRefused: true,
            };
          }
        }
        // Any insert failure, including a unique violation, reaches the
        // outer catch. Compensation belongs there, after the transaction has
        // released its advisory lock.
        await insertSpeakingGradingJob(transaction, input.job);
        return { created: true };
      },
    );
    if (!outcome.created) await compensate();
    return outcome;
  } catch (error) {
    // Any throw from here means the row did not commit, including a commit
    // that failed after the callback returned (transaction timeout).
    await compensate();
    if (!isKeyUniquenessViolation(error)) throwStoreUnavailable(error);
    return recoverKeyedJob(client, error, input.job, unexpiredSince);
  }
}

/** Returns the job a concurrent submission with the same key committed. */
async function recoverKeyedJob(
  client: PrismaClient,
  error: unknown,
  job: NewSpeakingGradingJob,
  unexpiredSince: Date,
): Promise<SpeakingGradingJobCreationOutcome> {
  const idempotencyKey = job.idempotencyKey;
  const existing =
    idempotencyKey === undefined
      ? undefined
      : await withOrganizationTransaction(
          client,
          job.organizationId,
          async (transaction) =>
            requireMatchingKeyedJob(
              await selectKeyedJob(transaction, {
                organizationId: job.organizationId,
                environment: job.environment,
                endUserId: job.endUserId,
                idempotencyKey,
                unexpiredSince,
              }),
              job,
            ),
        );
  if (existing !== undefined) {
    return { created: false, existingJobId: existing.jobId };
  }
  throwStoreUnavailable(error);
}
