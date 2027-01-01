import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { connectCliRedis } from '@/cli/clients/runtime/cli-redis';
import { internalError } from '@/common/errors/app-error';
import {
  type QuotaReconciliationEvent,
  QuotaReconciliationService,
  type QuotaReconciliationSummary,
} from '@/modules/metering/public/quota-reconciliation';
import { PostgresQuotaReconciliationRepository } from '@/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository';
import {
  RedisQuotaReconciliationCounter,
  type RedisQuotaReconciliationEvalClient,
} from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';

export { parseTargetMonth } from '@/modules/metering/public/quota-reconciliation';

interface QuotaReconciliationCliInput {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly requestedMonth?: string;
  readonly now?: Date;
  readonly dryRun?: boolean;
  /** The restore path: raise a counter, never lower a surviving one. */
  readonly neverLower?: boolean;
  readonly emit?: (line: string) => void;
}

export function formatQuotaReconciliationEvent(
  event: QuotaReconciliationEvent,
): string {
  if (event.type === 'reconciled' || event.type === 'preview') {
    return JSON.stringify({
      event:
        event.type === 'preview'
          ? 'quota_reconcile_preview'
          : 'quota_reconciled',
      organization_id: event.result.organizationId,
      month: event.result.month,
      billable_count: event.result.billableCount,
      quota: event.result.quota,
      over_quota: event.result.overQuota,
      excess: event.result.excess,
    });
  }

  if (event.type === 'drift_corrected' || event.type === 'drift_preview') {
    return JSON.stringify({
      event:
        event.type === 'drift_preview'
          ? 'quota_reconciliation_drift_preview'
          : 'quota_reconciliation_drift_corrected',
      organization_id: event.organizationId,
      month: event.month,
      postgres_count: event.postgresCount,
      redis_count: event.redisCount,
      ...(event.redisCountInvalid === true
        ? { redis_count_invalid: true }
        : {}),
      drift_requests: event.driftRequests,
      threshold_requests: event.thresholdRequests,
    });
  }

  if (event.type === 'never_lower') {
    return JSON.stringify({
      event: 'quota_reconcile_never_lower',
      organization_id: event.organizationId,
      month: event.month,
      postgres_count: event.postgresCount,
      redis_count: event.redisCount,
      outcome: event.outcome,
    });
  }

  if (event.type === 'failed') {
    return JSON.stringify({
      event: 'quota_reconcile_failed',
      organization_id: event.organizationId,
      month: event.month,
      reconciled: event.reconciled,
      over_quota: event.overQuota,
      drifted_organizations: event.driftedOrganizations,
      drift_requests: event.driftRequests,
      failed: event.failed,
    });
  }

  return JSON.stringify({
    event:
      event.type === 'preview_summary'
        ? 'quota_reconcile_preview_summary'
        : 'quota_reconcile_summary',
    month: event.month,
    reconciled: event.summary.reconciled,
    over_quota: event.summary.overQuota,
    drifted_organizations: event.summary.driftedOrganizations,
    drift_requests: event.summary.driftRequests,
    status:
      event.summary.failed > 0 ||
      event.summary.driftedOrganizations > 0 ||
      event.summary.driftRequests > 0 ||
      event.summary.overQuota > 0
        ? 'attention'
        : 'healthy',
    failed: event.summary.failed,
  });
}

/**
 * The gateway's request-path client gives a command 100 ms, which a Redis
 * reached over the network can miss: the write failed on production and the
 * process then stayed alive, because `quit()` on that client rejects without
 * closing the socket. This one connects first, allows seconds, and always lets
 * go of the socket.
 */
async function connectRedis(
  url: string,
): Promise<RedisQuotaReconciliationEvalClient> {
  const redis = await connectCliRedis(url);
  return {
    get: async (key) => redis.get(key),
    set: async (key, value, mode, seconds) =>
      redis.set(key, value, mode, seconds),
    eval: async (script, numberOfKeys, ...args) =>
      Number(await redis.eval(script, numberOfKeys, ...args)),
    quit: async () => {
      await redis.quit().catch(() => undefined);
      redis.disconnect();
    },
  };
}

async function connectReconciliation(
  input: QuotaReconciliationCliInput,
): Promise<{
  repository: Pick<PostgresQuotaReconciliationRepository, 'list' | 'close'>;
  counter: RedisQuotaReconciliationCounter;
}> {
  const repository = new PostgresQuotaReconciliationRepository(
    await createOperatorMeteringClient(input.databaseUrl),
  );
  let redisClient: RedisQuotaReconciliationEvalClient;
  try {
    redisClient = await connectRedis(input.redisUrl);
  } catch (error) {
    // Preserve the connect error; a close failure must not replace it (#2294).
    await repository.close().catch(() => undefined);
    throw error;
  }

  return {
    repository,
    counter: new RedisQuotaReconciliationCounter(redisClient),
  };
}

export async function runQuotaReconciliationCommand(
  input: QuotaReconciliationCliInput,
  connect: typeof connectReconciliation = connectReconciliation,
): Promise<QuotaReconciliationSummary> {
  if (input.databaseUrl.trim().length === 0) {
    throw internalError('DATABASE_URL is required');
  }
  if (input.redisUrl.trim().length === 0) {
    throw internalError('REDIS_URL is required');
  }
  const { repository, counter } = await connect(input);
  const service = new QuotaReconciliationService(
    repository,
    counter,
    () => input.now ?? new Date(),
  );
  const emit = input.emit ?? console.log;

  let summary: QuotaReconciliationSummary;
  try {
    summary = await service.reconcile(
      input.requestedMonth,
      (event) => emit(formatQuotaReconciliationEvent(event)),
      {
        dryRun: input.dryRun === true,
        ...(input.neverLower === true ? { restoreCounter: counter } : {}),
      },
    );
  } catch (error) {
    // Preserve the reconciliation error; cleanup failures must not replace
    // it, and both closes are still attempted (#2294).
    await counter.close().catch(() => undefined);
    await repository.close().catch(() => undefined);
    throw error;
  }
  await counter.close();
  await repository.close();
  return summary;
}
