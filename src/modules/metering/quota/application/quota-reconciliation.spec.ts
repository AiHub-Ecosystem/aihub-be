import {
  InvalidQuotaReconciliationMonthError,
  type QuotaReconciliationEvent,
  QuotaReconciliationService,
  parseTargetMonth,
} from './quota-reconciliation';

import {
  FakeCounter,
  FakeSnapshotPort,
} from '../../../../../test/support/metering/quota-reconciliation.spec-support';

describe('parseTargetMonth', () => {
  const now = new Date('2026-09-16T12:00:00.000Z');

  it('reads the current month when nothing is given', () => {
    expect(parseTargetMonth(undefined, now)).toEqual({
      month: '2026-09',
      from: new Date('2026-09-01T00:00:00.000Z'),
      to: new Date('2026-10-01T00:00:00.000Z'),
    });
  });

  it('reads a valid label into the period it names', () => {
    expect(parseTargetMonth('2026-07', now)).toEqual({
      month: '2026-07',
      from: new Date('2026-07-01T00:00:00.000Z'),
      to: new Date('2026-08-01T00:00:00.000Z'),
    });
  });

  it('refuses a malformed label', () => {
    expect(() => parseTargetMonth('2026-7', now)).toThrow(
      InvalidQuotaReconciliationMonthError,
    );
    expect(() => parseTargetMonth('2026-13', now)).toThrow(
      InvalidQuotaReconciliationMonthError,
    );
    expect(() => parseTargetMonth('nope', now)).toThrow(
      InvalidQuotaReconciliationMonthError,
    );
  });

  it('refuses a future month', () => {
    expect(() => parseTargetMonth('2026-10', now)).toThrow(
      InvalidQuotaReconciliationMonthError,
    );
  });

  it('refuses a month older than the twelve-month window', () => {
    expect(() => parseTargetMonth('2025-08', now)).toThrow(
      InvalidQuotaReconciliationMonthError,
    );
  });

  it('accepts the oldest month inside the window', () => {
    expect(parseTargetMonth('2025-09', now).month).toBe('2025-09');
  });
});

describe('QuotaReconciliationService', () => {
  const currentMonth = new Date('2026-09-16T21:00:00.000Z');
  const now = () => new Date(currentMonth.getTime());

  it('captures one UTC half-open window for the current month', async () => {
    const source = new FakeSnapshotPort([]);
    const counter = new FakeCounter();
    const service = new QuotaReconciliationService(source, counter, now);

    await expect(service.reconcile()).resolves.toEqual({
      reconciled: 0,
      overQuota: 0,
      driftedOrganizations: 0,
      driftRequests: 0,
      failed: 0,
    });
    expect(source.targets).toEqual([
      {
        month: '2026-09',
        from: new Date('2026-09-01T00:00:00.000Z'),
        to: new Date('2026-10-01T00:00:00.000Z'),
      },
    ]);
  });

  it('keeps reconciling healthy Organizations after one counter fails', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_a',
        monthlyRequestQuota: 10,
        billableRequestCount: 4,
      },
      {
        organizationId: 'org_b',
        monthlyRequestQuota: 10,
        billableRequestCount: 6,
      },
    ]);
    const counter = new FakeCounter();
    counter.failOrganizationId = 'org_a';
    counter.values.set('org_b:2026-09', 2);
    const service = new QuotaReconciliationService(source, counter, now);
    const events: QuotaReconciliationEvent[] = [];

    await expect(
      service.reconcileResilient(undefined, (event) => events.push(event)),
    ).resolves.toEqual({
      reconciled: 1,
      overQuota: 0,
      driftedOrganizations: 1,
      driftRequests: 4,
      failed: 1,
    });
    expect(counter.writes).toEqual([
      { organizationId: 'org_b', month: '2026-09', count: 6 },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'summary',
      summary: { failed: 1, driftedOrganizations: 1 },
    });
  });

  it.each(['2026-13', '2026-00', '2026-9', '2027-01'])(
    'rejects invalid target month %s before reading usage',
    async (month) => {
      const source = new FakeSnapshotPort([]);
      const service = new QuotaReconciliationService(
        source,
        new FakeCounter(),
        now,
      );

      await expect(service.reconcile(month)).rejects.toBeInstanceOf(
        InvalidQuotaReconciliationMonthError,
      );
      expect(source.targets).toHaveLength(0);
    },
  );

  it('accepts the current month and preceding twelve calendar months across a year boundary', async () => {
    const source = new FakeSnapshotPort([]);
    const counter = new FakeCounter();
    const service = new QuotaReconciliationService(
      source,
      counter,
      () => new Date('2026-01-01T00:00:00.000Z'),
    );

    await service.reconcile('2025-01');
    expect(source.targets[0]?.month).toBe('2025-01');
    await expect(service.reconcile('2024-12')).rejects.toBeInstanceOf(
      InvalidQuotaReconciliationMonthError,
    );
  });

  it('skips unlimited organizations, writes zeroes, and reports strict overages in order', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_zulu',
        monthlyRequestQuota: 2,
        billableRequestCount: 3,
      },
      {
        organizationId: 'org_unlimited',
        monthlyRequestQuota: null,
        billableRequestCount: 99,
      },
      {
        organizationId: 'org_alpha',
        monthlyRequestQuota: 10,
        billableRequestCount: 0,
      },
    ]);
    const counter = new FakeCounter();
    const events: QuotaReconciliationEvent[] = [];
    const service = new QuotaReconciliationService(source, counter, now);

    await service.reconcile('2026-09', (event) => events.push(event));

    expect(counter.writes).toEqual([
      { organizationId: 'org_alpha', month: '2026-09', count: 0 },
      { organizationId: 'org_zulu', month: '2026-09', count: 3 },
    ]);
    expect(events).toEqual([
      {
        type: 'reconciled',
        result: {
          organizationId: 'org_alpha',
          month: '2026-09',
          billableCount: 0,
          quota: 10,
          overQuota: false,
          excess: 0,
        },
      },
      {
        type: 'reconciled',
        result: {
          organizationId: 'org_zulu',
          month: '2026-09',
          billableCount: 3,
          quota: 2,
          overQuota: true,
          excess: 1,
        },
      },
      {
        type: 'drift_corrected',
        organizationId: 'org_zulu',
        month: '2026-09',
        postgresCount: 3,
        redisCount: 0,
        driftRequests: 3,
        thresholdRequests: 0,
      },
      {
        type: 'summary',
        month: '2026-09',
        summary: {
          reconciled: 2,
          overQuota: 1,
          driftedOrganizations: 1,
          driftRequests: 3,
          failed: 0,
        },
      },
    ]);
  });

  it('reports an organization sitting exactly at its quota as over, matching admission', async () => {
    const source = new FakeSnapshotPort([
      {
        organizationId: 'org_exact',
        monthlyRequestQuota: 4,
        billableRequestCount: 4,
      },
    ]);
    const counter = new FakeCounter();
    const events: QuotaReconciliationEvent[] = [];
    const service = new QuotaReconciliationService(source, counter, now);

    await service.reconcile('2026-09', (event) => events.push(event));

    expect(events).toEqual([
      {
        type: 'reconciled',
        result: {
          organizationId: 'org_exact',
          month: '2026-09',
          billableCount: 4,
          quota: 4,
          overQuota: true,
          excess: 0,
        },
      },
      {
        type: 'drift_corrected',
        organizationId: 'org_exact',
        month: '2026-09',
        postgresCount: 4,
        redisCount: 0,
        driftRequests: 4,
        thresholdRequests: 0,
      },
      {
        type: 'summary',
        month: '2026-09',
        summary: {
          reconciled: 1,
          overQuota: 1,
          driftedOrganizations: 1,
          driftRequests: 4,
          failed: 0,
        },
      },
    ]);
  });

  // A quota of 0 means no Production access yet (ADR-0271), not a used-up one.
  it.each([
    { count: 0, overQuota: 0 },
    { count: 1, overQuota: 1 },
  ])(
    'counts $overQuota over quota for a zero quota with $count billable requests',
    async ({ count, overQuota }) => {
      const source = new FakeSnapshotPort([
        {
          organizationId: 'org_no_access',
          monthlyRequestQuota: 0,
          billableRequestCount: count,
        },
      ]);
      const service = new QuotaReconciliationService(
        source,
        new FakeCounter(),
        now,
      );

      await expect(service.reconcile('2026-09')).resolves.toMatchObject({
        reconciled: 1,
        overQuota,
      });
    },
  );

  describe('--never-lower (the restore path, ADR-0265)', () => {
    it('keeps a higher surviving Redis counter and writes nothing', async () => {
      const source = new FakeSnapshotPort([
        {
          organizationId: 'org_old_db',
          monthlyRequestQuota: 100,
          billableRequestCount: 3,
        },
      ]);
      const counter = new FakeCounter();
      counter.values.set('org_old_db:2026-09', 8);
      const events: QuotaReconciliationEvent[] = [];
      const service = new QuotaReconciliationService(source, counter, now);

      await service.reconcile('2026-09', (event) => events.push(event), {
        restoreCounter: counter,
      });

      expect(counter.writes).toEqual([]);
      expect(events[0]).toEqual({
        type: 'never_lower',
        organizationId: 'org_old_db',
        month: '2026-09',
        postgresCount: 3,
        redisCount: 8,
        outcome: 'preserved',
      });
    });

    it('raises a missing or lower counter to the durable count', async () => {
      const source = new FakeSnapshotPort([
        {
          organizationId: 'org_missing',
          monthlyRequestQuota: 100,
          billableRequestCount: 4,
        },
        {
          organizationId: 'org_lower',
          monthlyRequestQuota: 100,
          billableRequestCount: 6,
        },
      ]);
      const counter = new FakeCounter();
      counter.values.set('org_lower:2026-09', 2);
      const service = new QuotaReconciliationService(source, counter, now);

      await service.reconcile('2026-09', () => undefined, {
        restoreCounter: counter,
      });

      expect(counter.writes).toEqual([
        { organizationId: 'org_lower', month: '2026-09', count: 6 },
        { organizationId: 'org_missing', month: '2026-09', count: 4 },
      ]);
    });

    it('raises a missing key and a stored zero alike, and reports the real Redis value', async () => {
      const source = new FakeSnapshotPort([
        {
          organizationId: 'org_missing',
          monthlyRequestQuota: 100,
          billableRequestCount: 4,
        },
        {
          organizationId: 'org_zero',
          monthlyRequestQuota: 100,
          billableRequestCount: 4,
        },
      ]);
      const counter = new FakeCounter();
      counter.values.set('org_zero:2026-09', 0);
      const events: QuotaReconciliationEvent[] = [];
      const service = new QuotaReconciliationService(source, counter, now);

      await service.reconcile('2026-09', (event) => events.push(event), {
        restoreCounter: counter,
      });

      expect(events[0]).toMatchObject({ redisCount: null, outcome: 'raised' });
      expect(events[1]).toMatchObject({ redisCount: 0, outcome: 'raised' });
    });
  });
});
