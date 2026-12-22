import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { connectCliRedis } from '@/cli/clients/runtime/cli-redis';
import { internalError } from '@/common/errors/app-error';
import { loadRuntimeConfiguration } from '@/config/runtime-configuration';
import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { PostgresBillingIdentityReader } from '@/modules/metering/billing/infrastructure/postgres-billing-identities';
import {
  RestoreEvidenceCliStore,
  type RestoreSandboxBudget,
} from './restore-evidence-cli-store';
import type {
  RestoreEvidenceCliInput,
  RestoreEvidenceStore,
} from './restore-evidence-store';
import type { RestoreRedisClient } from './restore-redis-evidence';

export function restoreSandboxBudgetSettings(
  environment: Readonly<Record<string, string | undefined>>,
): {
  trial: {
    organizationId: string | undefined;
    approvedMonth: string | undefined;
  };
  budget: {
    accountMonthlyLimit: number;
    environmentMonthlyLimit: number;
    standingMonthlyReserve: number;
  };
} {
  const configuration = loadRuntimeConfiguration(environment);
  return {
    trial: {
      organizationId: configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID,
      approvedMonth: configuration.AIHUB_SANDBOX_TRIAL_APPROVED_MONTH,
    },
    budget: {
      accountMonthlyLimit: configuration.AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT,
      environmentMonthlyLimit:
        configuration.AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
      standingMonthlyReserve:
        configuration.AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE,
    },
  };
}

/**
 * Binds `restore:evidence` to the real stores, and closes them exactly once:
 * a command error stays primary and a close failure never replaces it (#2294).
 */
export async function withRestoreEvidenceStore<T>(
  input: RestoreEvidenceCliInput,
  run: (store: RestoreEvidenceStore) => Promise<T>,
): Promise<T> {
  const sandboxBudgetSettings = restoreSandboxBudgetSettings(
    input.env ?? process.env,
  );
  const prisma = await createOperatorMeteringClient(input.databaseUrl);
  // A dump source reads no live Redis at all, so it opens no connection.
  const dumpSourced = input.sourceKind === 'dump';
  const redisConnection = dumpSourced
    ? undefined
    : await connectCliRedis(input.redisUrl);
  function requireRedis(): NonNullable<typeof redisConnection> {
    if (redisConnection === undefined) {
      throw internalError('Redis is unavailable for live restore evidence');
    }
    return redisConnection;
  }
  const redis: RestoreRedisClient = {
    scan: async (cursor, match, pattern, count, size) =>
      requireRedis().scan(cursor, match, pattern, count, size),
    mget: async (keys) => requireRedis().mget(...keys),
    get: async (key) => requireRedis().get(key),
    set: async (key, value, mode, seconds) =>
      requireRedis().set(key, value, mode, seconds),
    eval: async (script, numberOfKeys, ...args) =>
      Number(await requireRedis().eval(script, numberOfKeys, ...args)),
    quit: async () => {
      if (redisConnection === undefined) return;
      await redisConnection.quit().catch(() => undefined);
      redisConnection.disconnect();
    },
  };
  const budget = new PostgresSandboxDispatchBudget(
    prisma,
    undefined,
    sandboxBudgetSettings.trial,
    {
      ...sandboxBudgetSettings.budget,
      organizationPolicyReader: prisma,
    },
  );
  const sandbox: RestoreSandboxBudget = {
    allowanceFor: async (organizationId, monthStart) =>
      budget.allowanceFor(organizationId, monthStart),
  };

  let result: T | undefined;
  let primaryError: unknown;
  let failed = false;
  try {
    result = await run(
      new RestoreEvidenceCliStore({
        database: prisma,
        redis,
        redisDatabase: redisDatabaseOf(input.redisUrl),
        sandbox,
        billingIdentities: new PostgresBillingIdentityReader(prisma),
        dumpSourced,
      }),
    );
  } catch (error) {
    primaryError = error;
    failed = true;
  }
  await redis.quit().catch(() => undefined);
  await budget.onModuleDestroy().catch(() => undefined);
  await prisma.close().catch(() => undefined);
  if (failed) throw primaryError;
  return result as T;
}

function redisDatabaseOf(url: string): number | undefined {
  try {
    const path = new URL(url).pathname.replace(/^\//, '');
    return path === '' ? 0 : Number(path);
  } catch {
    return undefined;
  }
}
