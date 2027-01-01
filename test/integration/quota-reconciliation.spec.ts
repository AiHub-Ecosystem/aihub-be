import type { GradedAdmissionRequest } from '@/modules/gateway/admission/application/graded-admission.port';
import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import {
  type QuotaReconciliationEvent,
  QuotaReconciliationService,
} from '@/modules/metering/public/quota-reconciliation';
import type {
  QuotaCounterOverwritePort,
  QuotaOrganizationSnapshot,
  QuotaReconciliationSnapshotPort,
  QuotaReconciliationTarget,
} from '@/modules/metering/quota/application/quota-reconciliation.port';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import {
  RedisQuotaReconciliationCounter,
  type RedisQuotaReconciliationEvalClient,
} from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';

class InMemoryRedis implements RedisQuotaReconciliationEvalClient {
  readonly values = new Map<string, string>();
  readonly reads: string[] = [];
  failReadKey: string | undefined;
  failWriteKey: string | undefined;
  unavailable = false;

  async get(key: string): Promise<string | null> {
    this.reads.push(key);
    if (this.unavailable) throw new Error('Command timed out');
    if (key === this.failReadKey) {
      throw Object.assign(new Error('synthetic key read failure'), {
        name: 'ReplyError',
      });
    }
    return this.values.get(key) ?? null;
  }

  async set(
    key: string,
    value: string,
    _mode: 'EX',
    _seconds: number,
  ): Promise<string> {
    if (key === this.failWriteKey) {
      throw Object.assign(new Error('synthetic key write failure'), {
        name: 'ReplyError',
      });
    }
    this.values.set(key, value);
    return 'OK';
  }

  async quit(): Promise<void> {}

  async eval(
    _script: string,
    _numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    const [key, value] = args;
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new Error('unexpected eval arguments');
    }
    const current = this.values.get(key);
    if (current !== undefined && Number(current) > Number(value)) return 0;
    this.values.set(key, value);
    return 1;
  }
}

describe('quota reconciliation after Redis state reset', () => {
  // Adapter paths have separate unit specs: redis-quota-reconciliation.counter.spec.ts and postgres-quota-reconciliation.repository.spec.ts.
  it('rebuilds a missing active-period counter from durable usage and stays idempotent', async () => {
    const redis = new InMemoryRedis();
    const counter: QuotaCounterOverwritePort =
      new RedisQuotaReconciliationCounter(redis);
    const snapshot: QuotaOrganizationSnapshot = {
      organizationId: 'org_alpha',
      monthlyRequestQuota: 100,
      billableRequestCount: 3,
    };
    const source: QuotaReconciliationSnapshotPort = {
      async list(_target: QuotaReconciliationTarget) {
        return [snapshot];
      },
    };
    const service = new QuotaReconciliationService(
      source,
      counter,
      () => new Date('2026-09-16T12:00:00.000Z'),
    );
    const events: QuotaReconciliationEvent[] = [];

    await expect(
      service.reconcile('2026-09', (event) => events.push(event), {
        driftThresholdAbs: 0,
        driftThresholdFraction: 0.05,
      }),
    ).resolves.toMatchObject({ driftedOrganizations: 1, driftRequests: 3 });
    await expect(
      service.reconcile('2026-09', undefined, {
        driftThresholdAbs: 0,
        driftThresholdFraction: 0.05,
      }),
    ).resolves.toMatchObject({ driftedOrganizations: 0, driftRequests: 0 });

    expect(redis.values.get('aihub:v1:quota:org_alpha:2026-09')).toBe('3');
    const correction = events.find((event) => event.type === 'drift_corrected');
    expect(correction).toMatchObject({
      type: 'drift_corrected',
      organizationId: 'org_alpha',
      month: '2026-09',
      postgresCount: 3,
      redisCount: 0,
      driftRequests: 3,
    });
    const thresholdRequests =
      correction?.type === 'drift_corrected'
        ? correction.thresholdRequests
        : Number.NaN;
    expect(thresholdRequests).toBeCloseTo(0.15);
  });
});

describe('quota reconciliation with a corrupt or unreadable counter (#2066)', () => {
  const month = '2026-09';
  const key = (organizationId: string): string =>
    'aihub:v1:quota:' + organizationId + ':' + month;

  function setup(billableCountB = 6) {
    const redis = new InMemoryRedis();
    redis.values.set(key('org_a'), '4');
    redis.values.set(key('org_b'), '6');
    redis.values.set(key('org_c'), '1');
    const service = new QuotaReconciliationService(
      {
        list: async () => [
          {
            organizationId: 'org_c',
            monthlyRequestQuota: 100,
            billableRequestCount: 8,
          },
          {
            organizationId: 'org_b',
            monthlyRequestQuota: 100,
            billableRequestCount: billableCountB,
          },
          {
            organizationId: 'org_a',
            monthlyRequestQuota: 100,
            billableRequestCount: 4,
          },
        ],
      },
      new RedisQuotaReconciliationCounter(redis),
      () => new Date('2026-09-16T12:00:00.000Z'),
    );
    const events: QuotaReconciliationEvent[] = [];
    const emit = (event: QuotaReconciliationEvent): void => {
      events.push(event);
    };
    return { redis, service, events, emit };
  }

  it.each(['nightly', 'scrubber'] as const)(
    '%s repairs the corrupt middle counter and the later drift in the same pass',
    async (mode) => {
      const { redis, service, events, emit } = setup();
      const invalid = 'synthetic-invalid-private-value';
      redis.values.set(key('org_b'), invalid);
      const summary =
        mode === 'nightly'
          ? await service.reconcile(month, emit)
          : await service.reconcileResilient(month, emit);

      expect(summary).toMatchObject({ reconciled: 3, failed: 0 });
      expect(redis.values.get(key('org_b'))).toBe('6');
      expect(redis.values.get(key('org_c'))).toBe('8');
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'drift_corrected',
          organizationId: 'org_b',
          redisCount: null,
          redisCountInvalid: true,
          driftRequests: null,
        }),
      );
      expect(JSON.stringify(events)).not.toContain(invalid);
    },
  );

  it('repairs an invalid counter even when the numeric drift threshold is large', async () => {
    const { redis, service, emit } = setup(0);
    redis.values.set(key('org_b'), '9007199254740992');
    await expect(
      service.reconcileResilient(month, emit, { driftThresholdAbs: 1000 }),
    ).resolves.toMatchObject({
      reconciled: 3,
      failed: 0,
      driftedOrganizations: 1,
      driftRequests: 0,
    });
    expect(redis.values.get(key('org_b'))).toBe('0');
    expect(redis.values.get(key('org_c'))).toBe('1');
  });

  it('repairs a later drifted counter in the scrubber after repairing a corrupt one', async () => {
    const { redis, service, emit } = setup();
    redis.values.set(key('org_b'), '-1');
    await expect(
      service.reconcileResilient(month, emit),
    ).resolves.toMatchObject({
      reconciled: 3,
      failed: 0,
      driftedOrganizations: 2,
      driftRequests: 7,
    });
    expect(redis.values.get(key('org_b'))).toBe('6');
    expect(redis.values.get(key('org_c'))).toBe('8');
  });

  it('previews an invalid count as drift without guessing its numeric value or writing it', async () => {
    const { redis, service, events, emit } = setup();
    redis.values.set(key('org_b'), '1.5');
    await expect(
      service.reconcile(month, emit, { dryRun: true }),
    ).resolves.toMatchObject({
      reconciled: 3,
      failed: 0,
      driftedOrganizations: 2,
      driftRequests: 7,
    });
    expect(redis.values.get(key('org_b'))).toBe('1.5');
    expect(redis.values.get(key('org_c'))).toBe('1');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'drift_preview',
        organizationId: 'org_b',
        redisCount: null,
        redisCountInvalid: true,
        driftRequests: null,
      }),
    );
  });

  it.each(['read', 'write'] as const)(
    'repairs later Organizations before rejecting a failed %s pass',
    async (operation) => {
      const { redis, service, events, emit } = setup();
      if (operation === 'read') redis.failReadKey = key('org_b');
      else redis.failWriteKey = key('org_b');
      await expect(service.reconcile(month, emit)).rejects.toThrow(
        'quota reconciliation failed',
      );
      expect(redis.values.get(key('org_c'))).toBe('8');
      expect(events.at(-1)).toMatchObject({
        type: 'summary',
        summary: { reconciled: 2, failed: 1 },
      });
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'failed', organizationId: 'org_b' }),
      );
    },
  );

  it.each(['nightly', 'scrubber'] as const)(
    '%s stops after the first transport failure',
    async (mode) => {
      const { redis, service, events, emit } = setup();
      redis.unavailable = true;
      const run =
        mode === 'nightly'
          ? service.reconcile(month, emit)
          : service.reconcileResilient(month, emit);
      const outcome = await run.then(
        () => 'reported',
        () => 'rejected',
      );
      expect(outcome).toBe(mode === 'nightly' ? 'rejected' : 'reported');
      expect(redis.reads).toEqual([key('org_a')]);
      expect(events.at(-1)).toMatchObject({
        type: 'summary',
        summary: { reconciled: 0, failed: 1 },
      });
    },
  );

  it('counts multiple isolated failures and still repairs a healthy peer', async () => {
    const { redis, service, events, emit } = setup();
    redis.failReadKey = key('org_a');
    redis.failWriteKey = key('org_b');
    await expect(service.reconcile(month, emit)).rejects.toThrow(
      'quota reconciliation failed',
    );
    expect(redis.values.get(key('org_c'))).toBe('8');
    expect(events.at(-1)).toMatchObject({
      type: 'summary',
      summary: { reconciled: 1, failed: 2 },
    });
  });

  it('does not guess a corrupt surviving value in never-lower restore mode', async () => {
    const { redis, events, emit } = setup();
    redis.values.set(key('org_b'), 'invalid');
    redis.values.set(key('org_c'), '9');
    const counter = new RedisQuotaReconciliationCounter(redis);
    const service = new QuotaReconciliationService(
      {
        list: async () => [
          {
            organizationId: 'org_b',
            monthlyRequestQuota: 100,
            billableRequestCount: 6,
          },
          {
            organizationId: 'org_c',
            monthlyRequestQuota: 100,
            billableRequestCount: 8,
          },
        ],
      },
      counter,
      () => new Date('2026-09-16T12:00:00.000Z'),
    );
    await expect(
      service.reconcile(month, emit, { restoreCounter: counter }),
    ).rejects.toThrow('quota reconciliation failed');
    expect(redis.values.get(key('org_b'))).toBe('invalid');
    expect(redis.values.get(key('org_c'))).toBe('9');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'never_lower',
        organizationId: 'org_c',
        outcome: 'preserved',
      }),
    );
  });

  it('refuses corrupt quota without spending rate capacity and admits immediately after repair', async () => {
    const { redis, service, emit } = setup();
    redis.values.set(key('org_b'), 'invalid');
    const now = new Date('2026-09-16T12:00:00.000Z');
    const logger = { warn: jest.fn(), log: jest.fn() };
    let rateCount = 0;
    const admission = new RedisGradedAdmission(
      { evalNumbers: async () => [0, ++rateCount, 1000, 0, 0, 0] },
      () => now.getTime(),
      () => 0,
      logger,
      new RedisQuotaCounter(redis, () => now, logger),
    );
    const request: GradedAdmissionRequest = {
      organizationId: 'org_b',
      apiKeyId: 'ak_b',
      requestId: 'req_b',
      operation: 'speaking.grading-json',
      environment: 'production',
      rateLimitRpm: 60,
      monthlyRequestQuota: 100,
      hardStopOnQuota: true,
      retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
    };
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await expect(admission.consume(request)).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
    }
    expect(rateCount).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.log).not.toHaveBeenCalled();
    await service.reconcile(month, emit);
    await expect(admission.consume(request)).resolves.toMatchObject({
      stage: 'admitted',
      rate: { remaining: 59 },
    });
    expect(rateCount).toBe(1);
    expect(logger.log).toHaveBeenCalledTimes(1);
  });
});
