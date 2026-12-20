import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { connectCliRedis } from '@/cli/clients/runtime/cli-redis';
import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import {
  RestoreEvidenceCliStore,
  type RestoreSandboxBudget,
} from './restore-evidence-cli-store';
import type {
  RestoreEvidenceCliInput,
  RestoreEvidenceStore,
} from './restore-evidence-store';
import type { RestoreRedisClient } from './restore-redis-evidence';

/**
 * Binds `restore:evidence` to the real stores, and closes them exactly once:
 * a command error stays primary and a close failure never replaces it (#2294).
 */
export async function withRestoreEvidenceStore<T>(
  input: RestoreEvidenceCliInput,
  run: (store: RestoreEvidenceStore) => Promise<T>,
): Promise<T> {
  const prisma = await createOperatorMeteringClient(input.databaseUrl);
  const redisConnection = await connectCliRedis(input.redisUrl);
  const redis: RestoreRedisClient = {
    scan: async (cursor, match, pattern, count, size) =>
      redisConnection.scan(cursor, match, pattern, count, size),
    mget: async (keys) => redisConnection.mget(...keys),
    get: async (key) => redisConnection.get(key),
    set: async (key, value, mode, seconds) =>
      redisConnection.set(key, value, mode, seconds),
    eval: async (script, numberOfKeys, ...args) =>
      Number(await redisConnection.eval(script, numberOfKeys, ...args)),
    quit: async () => {
      await redisConnection.quit().catch(() => undefined);
      redisConnection.disconnect();
    },
  };
  const budget = new PostgresSandboxDispatchBudget(
    prisma,
    undefined,
    undefined,
    {
      organizationPolicyReader: prisma,
    },
  );
  const sandbox: RestoreSandboxBudget = {
    allowanceFor: async (organizationId) => budget.allowanceFor(organizationId),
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
