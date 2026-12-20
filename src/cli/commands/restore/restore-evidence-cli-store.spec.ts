import type { BillingIdentityReader } from '@/modules/metering/public/billing-statement';
import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import {
  RestoreEvidenceCliStore,
  type RestoreSandboxBudget,
} from './restore-evidence-cli-store';
import type { RestoreRedisClient } from './restore-redis-evidence';

function storeWithSandboxStatus(status: string): RestoreEvidenceCliStore {
  const redis: RestoreRedisClient = {
    scan: async () => ['0', []],
    mget: async () => [],
    get: async () => null,
    set: async () => 'OK',
    eval: async () => 0,
    quit: async () => undefined,
  };
  const sandbox: RestoreSandboxBudget = { allowanceFor: async () => null };
  const billingIdentities: BillingIdentityReader = {
    read: async () => ({ closures: [], adjustments: [] }),
  };
  return new RestoreEvidenceCliStore({
    // Only the Sandbox read is reached: it runs first and must refuse.
    database: {
      $queryRawUnsafe: async <T>() =>
        [{ request_id: 'req_1', status }] as unknown as T,
      $executeRawUnsafe: async () => 0,
      $transaction: async (work) => work(undefined as never),
    },
    redis,
    redisDatabase: 0,
    sandbox,
    billingIdentities,
  });
}

describe('RestoreEvidenceCliStore Sandbox status', () => {
  it('refuses a status that is neither reserved nor released', async () => {
    // Reading a corrupted status as released would suppress the unknown for a
    // unit that may still be held, so it fails closed instead.
    await expect(
      storeWithSandboxStatus('lost').check(exampleBaseline(), new Date()),
    ).rejects.toThrow('sandbox status is invalid');
  });
});
