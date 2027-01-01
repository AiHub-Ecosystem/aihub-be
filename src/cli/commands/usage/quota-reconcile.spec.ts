import { RedisQuotaReconciliationCounter } from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';
import {
  formatQuotaReconciliationEvent,
  runQuotaReconciliationCommand,
} from './quota-reconcile';

describe('formatQuotaReconciliationEvent', () => {
  it('maps successful organization results to the stable JSON boundary', () => {
    expect(
      formatQuotaReconciliationEvent({
        type: 'reconciled',
        result: {
          organizationId: 'org_alpha',
          month: '2026-09',
          billableCount: 3,
          quota: 2,
          overQuota: true,
          excess: 1,
        },
      }),
    ).toBe(
      JSON.stringify({
        event: 'quota_reconciled',
        organization_id: 'org_alpha',
        month: '2026-09',
        billable_count: 3,
        quota: 2,
        over_quota: true,
        excess: 1,
      }),
    );
  });

  it('maps summary and partial-failure events without raw error details', () => {
    expect(
      formatQuotaReconciliationEvent({
        type: 'failed',
        organizationId: 'org_zulu',
        month: '2026-09',
        reconciled: 1,
        overQuota: 0,
        driftedOrganizations: 1,
        driftRequests: 4,
        failed: 1,
      }),
    ).toBe(
      JSON.stringify({
        event: 'quota_reconcile_failed',
        organization_id: 'org_zulu',
        month: '2026-09',
        reconciled: 1,
        over_quota: 0,
        drifted_organizations: 1,
        drift_requests: 4,
        failed: 1,
      }),
    );
    expect(
      formatQuotaReconciliationEvent({
        type: 'summary',
        month: '2026-09',
        summary: {
          reconciled: 2,
          overQuota: 1,
          driftedOrganizations: 1,
          driftRequests: 7,
          failed: 0,
        },
      }),
    ).toBe(
      JSON.stringify({
        event: 'quota_reconcile_summary',
        month: '2026-09',
        reconciled: 2,
        over_quota: 1,
        drifted_organizations: 1,
        drift_requests: 7,
        status: 'attention',
        failed: 0,
      }),
    );
  });

  it('raises attention for drift and over-quota findings but not healthy runs', () => {
    const summary = (overQuota: number, driftRequests: number) =>
      formatQuotaReconciliationEvent({
        type: 'summary',
        month: '2026-09',
        summary: {
          reconciled: 1,
          overQuota,
          driftedOrganizations: driftRequests > 0 ? 1 : 0,
          driftRequests,
          failed: 0,
        },
      });

    expect(summary(0, 0)).toContain('"status":"healthy"');
    expect(summary(0, 2)).toContain('"status":"attention"');
    expect(summary(1, 0)).toContain('"status":"attention"');
  });

  it('formats a structured correction audit line with only counts and identifiers', () => {
    expect(
      formatQuotaReconciliationEvent({
        type: 'drift_corrected',
        organizationId: 'org_alpha',
        month: '2026-09',
        postgresCount: 42,
        redisCount: 0,
        driftRequests: 42,
        thresholdRequests: 5,
      }),
    ).toBe(
      JSON.stringify({
        event: 'quota_reconciliation_drift_corrected',
        organization_id: 'org_alpha',
        month: '2026-09',
        postgres_count: 42,
        redis_count: 0,
        drift_requests: 42,
        threshold_requests: 5,
      }),
    );
  });

  it('marks an invalid counter correction without inventing the old count', () => {
    expect(
      JSON.parse(
        formatQuotaReconciliationEvent({
          type: 'drift_corrected',
          organizationId: 'org_a',
          month: '2026-09',
          postgresCount: 0,
          redisCount: null,
          redisCountInvalid: true,
          driftRequests: null,
          thresholdRequests: 0,
        }),
      ),
    ).toMatchObject({
      event: 'quota_reconciliation_drift_corrected',
      redis_count: null,
      redis_count_invalid: true,
      drift_requests: null,
    });
    expect(
      JSON.parse(
        formatQuotaReconciliationEvent({
          type: 'summary',
          month: '2026-09',
          summary: {
            reconciled: 1,
            failed: 0,
            overQuota: 0,
            driftedOrganizations: 1,
            driftRequests: 0,
          },
        }),
      ),
    ).toMatchObject({ status: 'attention' });
    expect(
      JSON.parse(
        formatQuotaReconciliationEvent({
          type: 'summary',
          month: '2026-09',
          summary: {
            reconciled: 0,
            failed: 1,
            overQuota: 0,
            driftedOrganizations: 0,
            driftRequests: 0,
          },
        }),
      ),
    ).toMatchObject({ status: 'attention', failed: 1 });
  });
});

describe('runQuotaReconciliationCommand', () => {
  it('repairs later Organizations and reports a command failure after one key error', async () => {
    const keyC = 'aihub:v1:quota:org_c:2026-09';
    const values = new Map<string, string>();
    const close = jest.fn(async () => undefined);
    const quit = jest.fn(async () => undefined);
    const counter = new RedisQuotaReconciliationCounter({
      get: async (key) => {
        if (key.includes(':org_b:'))
          throw Object.assign(new Error('synthetic key failure'), {
            name: 'ReplyError',
          });
        return values.get(key) ?? null;
      },
      set: async (key, value) => {
        values.set(key, value);
        return 'OK';
      },
      eval: async () => 0,
      quit,
    });
    const lines: string[] = [];
    await expect(
      runQuotaReconciliationCommand(
        {
          databaseUrl: 'postgres://unused',
          redisUrl: 'redis://unused',
          requestedMonth: '2026-09',
          now: new Date('2026-09-16T12:00:00.000Z'),
          emit: (line) => {
            lines.push(line);
          },
        },
        async () => ({
          counter,
          repository: {
            close,
            list: async () =>
              ['org_a', 'org_b', 'org_c'].map((organizationId) => ({
                organizationId,
                monthlyRequestQuota: 10,
                billableRequestCount: 3,
              })),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'QUOTA_RECONCILIATION_WRITE_FAILED' });
    expect(values.get(keyC)).toBe('3');
    expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({
      event: 'quota_reconcile_summary',
      reconciled: 2,
      failed: 1,
      status: 'attention',
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
