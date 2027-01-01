import {
  type QuotaReconciliationEvent,
  QuotaReconciliationService,
} from './quota-reconciliation';
import type { QuotaReconciliationSnapshotPort } from './quota-reconciliation.port';

import {
  FakeCounter,
  FakeSnapshotPort,
  now,
} from '../../../../../test/support/metering/quota-reconciliation.spec-support';

describe('QuotaReconciliationService', () => {
  it('previews the affected counters and drift without overwriting Redis', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 10,
        billableRequestCount: 4,
      },
    ]);
    const counter = new FakeCounter();
    const events: QuotaReconciliationEvent[] = [];
    const service = new QuotaReconciliationService(source, counter, now);

    await service.reconcile('2026-09', (event) => events.push(event), {
      dryRun: true,
    });

    expect(counter.writes).toEqual([]);
    expect(events).toEqual([
      {
        type: 'preview',
        result: {
          organizationId: 'org_alpha',
          month: '2026-09',
          billableCount: 4,
          quota: 10,
          overQuota: false,
          excess: 0,
        },
      },
      {
        type: 'drift_preview',
        organizationId: 'org_alpha',
        month: '2026-09',
        postgresCount: 4,
        redisCount: 0,
        driftRequests: 4,
        thresholdRequests: 0,
      },
      {
        type: 'preview_summary',
        month: '2026-09',
        summary: {
          reconciled: 1,
          overQuota: 0,
          driftedOrganizations: 1,
          driftRequests: 4,
          failed: 0,
        },
      },
    ]);
  });

  it('reruns idempotently against persistent counter state', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 10,
        billableRequestCount: 4,
      },
    ]);
    const counter = new FakeCounter();
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(service.reconcile('2026-09')).resolves.toMatchObject({
      driftedOrganizations: 1,
      driftRequests: 4,
    });
    await expect(service.reconcile('2026-09')).resolves.toMatchObject({
      driftedOrganizations: 0,
      driftRequests: 0,
    });

    expect(counter.values.get('org_alpha:2026-09')).toBe(4);
    expect(counter.writes).toHaveLength(2);
    expect(counter.writes[0]).toEqual(counter.writes[1]);
  });

  it('skips the write below the threshold but still rewrites every key without one', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 100,
        billableRequestCount: 0,
      },
    ]);
    const counter = new FakeCounter();
    const service = new QuotaReconciliationService(source, counter, now);

    await service.reconcile('2026-09', undefined, { driftThresholdAbs: 0 });
    expect(counter.writes).toHaveLength(0);

    await service.reconcile('2026-09');
    expect(counter.writes).toEqual([
      { organizationId: 'org_alpha', month: '2026-09', count: 0 },
    ]);
  });

  it('reports and repairs an overcount as request-unit drift', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 10,
        billableRequestCount: 4,
      },
    ]);
    const counter = new FakeCounter();
    counter.values.set('org_alpha:2026-09', 6);
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(service.reconcile('2026-09')).resolves.toMatchObject({
      driftedOrganizations: 1,
      driftRequests: 2,
    });
    expect(counter.values.get('org_alpha:2026-09')).toBe(4);
  });

  it('repairs only drift above the larger absolute or percentage threshold', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 20,
        billableRequestCount: 100,
      },
      {
        organizationId: 'org_beta',
        monthlyRequestQuota: 2_000,
        billableRequestCount: 1_000,
      },
    ]);
    const counter = new FakeCounter();
    counter.values.set('org_alpha:2026-09', 92);
    counter.values.set('org_beta:2026-09', 960);
    const events: QuotaReconciliationEvent[] = [];
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(
      service.reconcile('2026-09', (event) => events.push(event), {
        driftThresholdAbs: 5,
        driftThresholdFraction: 0.05,
      }),
    ).resolves.toMatchObject({ driftedOrganizations: 1, driftRequests: 8 });

    expect(counter.values.get('org_alpha:2026-09')).toBe(100);
    expect(counter.values.get('org_beta:2026-09')).toBe(960);
    expect(events.filter((event) => event.type === 'drift_corrected')).toEqual([
      {
        type: 'drift_corrected',
        organizationId: 'org_alpha',
        month: '2026-09',
        postgresCount: 100,
        redisCount: 92,
        driftRequests: 8,
        thresholdRequests: 5,
      },
    ]);
  });

  it('leaves earlier writes in place and emits a safe partial-failure event', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 10,
        billableRequestCount: 1,
      },
      {
        organizationId: 'org_zulu',
        monthlyRequestQuota: 10,
        billableRequestCount: 2,
      },
    ]);
    const counter = new FakeCounter();
    counter.failOrganizationId = 'org_zulu';
    const events: QuotaReconciliationEvent[] = [];
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(
      service.reconcile('2026-09', (event) => events.push(event)),
    ).rejects.toThrow('quota reconciliation failed');

    expect(counter.writes).toEqual([
      { organizationId: 'org_alpha', month: '2026-09', count: 1 },
    ]);
    expect(events).toEqual([
      {
        type: 'reconciled',
        result: {
          organizationId: 'org_alpha',
          month: '2026-09',
          billableCount: 1,
          quota: 10,
          overQuota: false,
          excess: 0,
        },
      },
      {
        type: 'drift_corrected',
        organizationId: 'org_alpha',
        month: '2026-09',
        postgresCount: 1,
        redisCount: 0,
        driftRequests: 1,
        thresholdRequests: 0,
      },
      {
        type: 'failed',
        organizationId: 'org_zulu',
        month: '2026-09',
        reconciled: 1,
        overQuota: 0,
        driftedOrganizations: 1,
        driftRequests: 1,
        failed: 1,
      },
      {
        type: 'summary',
        month: '2026-09',
        summary: {
          reconciled: 1,
          overQuota: 0,
          driftedOrganizations: 1,
          driftRequests: 1,
          failed: 1,
        },
      },
    ]);
  });

  it('does not write when the durable snapshot read fails', async () => {
    const source: QuotaReconciliationSnapshotPort = {
      list: async () => {
        throw new Error('database down');
      },
    };
    const counter = new FakeCounter();
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(service.reconcile('2026-09')).rejects.toThrow(
      'quota reconciliation read failed',
    );
    expect(counter.writes).toHaveLength(0);
  });
});
