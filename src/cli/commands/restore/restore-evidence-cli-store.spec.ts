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
        [
          {
            request_id: 'req_1',
            organization_id: 'org_a',
            api_key_id: null,
            month_start: '2026-12-01',
            pool: 'customer',
            status,
          },
        ] as unknown as T,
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

describe('RestoreEvidenceCliStore allowance', () => {
  const second = '2026-12-01T00:00:00.000Z';
  const requested: string[] = [];
  const allowance = {
    monthlyLimit: 2,
    reserved: 1,
    sharedMonthlyLimit: 500,
    sharedReserved: 1,
  };
  function storeWith(read: RestoreSandboxBudget['allowanceFor']) {
    requested.length = 0;
    const redis: RestoreRedisClient = {
      scan: async () => ['0', []],
      mget: async () => [],
      get: async () => null,
      set: async () => 'OK',
      eval: async () => 0,
      quit: async () => undefined,
    };
    return new RestoreEvidenceCliStore({
      database: {
        $queryRawUnsafe: async <T>(sql: string) => {
          // The usage aggregate: one row of zero counts, so it reads cleanly.
          if (sql.includes('COUNT(*) FILTER')) {
            return [
              {
                organization_id: 'org_a',
                operation: 'writing.task2.grade',
                month: '2026-12',
                success: 0,
                billable: 0,
              },
            ] as unknown as T;
          }
          // Every other read is a count (there are no usage or dispatch rows).
          if (sql.includes('COUNT(*)')) return [{ total: 0 }] as unknown as T;
          if (sql.includes('FROM sandbox_dispatch_reservations')) {
            return [
              {
                request_id: 'req_1',
                status: 'reserved',
                organization_id: 'org_a',
                api_key_id: null,
                month_start: '2026-12-01',
                pool: 'customer',
              },
            ] as unknown as T;
          }
          return [] as unknown as T;
        },
        $executeRawUnsafe: async () => 0,
        $transaction: async (work) => work(undefined as never),
      },
      redis,
      redisDatabase: 0,
      sandbox: {
        allowanceFor: async (organizationId, monthStart) => {
          requested.push(`${organizationId}@${monthStart.toISOString()}`);
          return read(organizationId, monthStart);
        },
      },
      billingIdentities: {
        read: async () => ({ closures: [], adjustments: [] }),
      },
    });
  }

  it('reads the allowance for the baseline month, not the current one', async () => {
    await storeWith(async () => allowance).check(exampleBaseline(), new Date());
    expect(requested).toEqual([`org_a@${second}`]);
  });

  it('reports a changed Organization or shared limit instead of clearing it', async () => {
    for (const [changed, kind] of [
      [{ monthlyLimit: 3 }, 'allowance_limit_changed'],
      [{ sharedMonthlyLimit: 501 }, 'shared_limit_changed'],
    ] as const) {
      const lines = (
        await storeWith(async () => ({ ...allowance, ...changed })).check(
          exampleBaseline(),
          new Date(),
        )
      ).lines.join('\n');
      expect(lines).toContain(`"kind":"${kind}"`);
    }
  });

  it('keeps an unreadable captured allowance unknown in the report', async () => {
    const baseline = exampleBaseline({
      sandbox: {
        ...exampleBaseline().sandbox,
        allowance: {
          defaults: [],
          overrides: [],
          effective: [],
          unreadable: ['org_a'],
        },
      },
    });
    const lines = (
      await storeWith(async () => allowance).check(baseline, new Date())
    ).lines.join('\n');
    expect(lines).toContain('"kind":"allowance_unreadable"');
  });
});
