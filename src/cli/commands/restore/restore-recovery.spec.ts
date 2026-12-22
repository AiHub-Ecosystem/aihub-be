import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply } from './restore-apply-plan';
import { sandboxInventory } from './restore-evidence-report';
import {
  compareIdempotency,
  compareInventory,
  compareQuota,
  compareSandbox,
  compareUsage,
} from './restore-recovery';

const NOW = new Date('2026-12-20T10:05:00.000Z');

describe('compareQuota', () => {
  const baseline = exampleBaseline();

  it('names a missing counter as missing, never as zero', () => {
    expect(compareQuota(baseline, new Map([['org_a:2026-12', null]]))).toEqual([
      expect.objectContaining({ outcome: 'missing', current: null }),
    ]);
  });

  it('keeps a higher surviving counter and marks a lower one', () => {
    expect(
      compareQuota(baseline, new Map([['org_a:2026-12', 9]]))[0]?.outcome,
    ).toBe('preserved');
    expect(
      compareQuota(baseline, new Map([['org_a:2026-12', 2]]))[0]?.outcome,
    ).toBe('lower');
  });
});

describe('compareSandbox', () => {
  const baseline = exampleBaseline();
  const current = {
    reservations: new Map<
      string,
      {
        organizationId: string;
        apiKeyId?: string | null;
        monthStart: string;
        pool: string;
        status: 'reserved' | 'released';
      }
    >(),
    defaults: new Map<string, number>(),
    overrides: new Map<string, number>(),
  };
  const fixture = baseline.sandbox.released.rows[0];
  if (fixture === undefined) throw new Error('fixture has no released row');
  /** The planned Sandbox steps for one comparison: conflicts must plan none. */
  function plannedSandboxSteps(
    comparison: ReturnType<typeof compareSandbox>,
  ): readonly unknown[] {
    return planRestoreApply(baseline, {
      quota: [],
      sandbox: comparison,
      idempotency: [],
      billingMissing: [],
    }).filter((step) => step.kind === 'sandbox_reservation');
  }

  it('lists a missing reservation and a released unit brought back reserved', () => {
    expect(
      compareSandbox(baseline, {
        ...current,
        reservations: new Map([
          [
            'req_2',
            {
              organizationId: fixture.organizationId,
              ...(fixture.apiKeyId === undefined
                ? {}
                : { apiKeyId: fixture.apiKeyId }),
              monthStart: fixture.monthStart,
              pool: fixture.pool,
              status: 'reserved',
            },
          ],
        ]),
      }).map((row) => row.kind),
    ).toEqual([
      'missing_reservation',
      'resurrected_released',
      'missing_allowance_default',
      'missing_allowance_override',
    ]);
  });

  it('reports a same-request row with another identity and plans no reinsert', () => {
    const reserved = baseline.sandbox.reserved.rows[0];
    if (reserved === undefined) throw new Error('fixture has no reserved row');
    // Same request id, wrong Organization: it is not the unit the baseline
    // proves, so it is a conflict, never overwritten or applied.
    const comparison = compareSandbox(baseline, {
      ...current,
      reservations: new Map([
        [
          reserved.requestId,
          {
            organizationId: 'org_other',
            monthStart: reserved.monthStart,
            pool: reserved.pool,
            status: 'reserved' as const,
          },
        ],
      ]),
    });
    expect(comparison).toContainEqual(
      expect.objectContaining({
        kind: 'reservation_conflict',
        requestId: reserved.requestId,
      }),
    );
    expect(comparison.map((row) => row.kind)).not.toContain(
      'missing_reservation',
    );
    expect(plannedSandboxSteps(comparison)).toEqual([]);
  });

  it('reports every identity field that differs as one distinct conflict', () => {
    const reserved = baseline.sandbox.reserved.rows[0];
    if (reserved === undefined) throw new Error('fixture has no reserved row');
    for (const [changed, expected] of [
      [{ organizationId: 'org_other' }, { organizationId: 'org_other' }],
      [{ apiKeyId: 'ak_other' }, {}],
      [{ monthStart: '2026-11-01' }, { monthStart: '2026-11-01' }],
      [{ pool: 'environment' }, {}],
    ] as const) {
      const comparison = compareSandbox(baseline, {
        ...current,
        reservations: new Map([
          [
            reserved.requestId,
            {
              organizationId: reserved.organizationId,
              ...(reserved.apiKeyId === undefined
                ? {}
                : { apiKeyId: reserved.apiKeyId }),
              monthStart: reserved.monthStart,
              pool: reserved.pool,
              status: 'reserved' as const,
              ...changed,
            },
          ],
        ]),
      });
      expect(comparison).toContainEqual(
        expect.objectContaining({
          kind: 'reservation_conflict',
          requestId: reserved.requestId,
          ...expected,
        }),
      );
      // Never a missing unit: the row exists with another identity, so an
      // insert-if-absent would treat it as already present.
      expect(comparison.map((row) => row.kind)).not.toContain(
        'missing_reservation',
      );
      expect(plannedSandboxSteps(comparison)).toEqual([]);
    }
  });

  it('keeps a status difference as its own unknown, not a row conflict', () => {
    const reserved = baseline.sandbox.reserved.rows[0];
    if (reserved === undefined) throw new Error('fixture has no reserved row');
    // Same Organization, month and pool, but the unit now reads released:
    // that is the released-after-reserved unknown, never overwritten.
    const comparison = compareSandbox(baseline, {
      ...current,
      reservations: new Map([
        [
          reserved.requestId,
          {
            organizationId: reserved.organizationId,
            ...(reserved.apiKeyId === undefined
              ? {}
              : { apiKeyId: reserved.apiKeyId }),
            monthStart: reserved.monthStart,
            pool: reserved.pool,
            status: 'released' as const,
          },
        ],
      ]),
    });
    expect(comparison.map((row) => row.kind)).toContain(
      'released_after_reserved',
    );
    expect(comparison.map((row) => row.kind)).not.toContain(
      'reservation_conflict',
    );
  });

  it('reports a conflicting limit instead of overwriting it', () => {
    expect(
      compareSandbox(baseline, {
        ...current,
        defaults: new Map([['2026-12-01', 5]]),
        overrides: new Map([['org_a:2026-12-01', 3]]),
      }),
    ).toEqual([
      expect.objectContaining({ kind: 'missing_reservation' }),
      expect.objectContaining({
        kind: 'allowance_conflict',
        baseline: 2,
        current: 3,
      }),
    ]);
  });
});

describe('compareIdempotency', () => {
  const baseline = exampleBaseline();
  const identity = {
    operation: 'writing.task2.grade',
    organizationId: 'org_a',
    actorScope: '',
    keySha256: 'a'.repeat(64),
  };
  const key = [
    identity.organizationId,
    identity.operation,
    identity.actorScope,
    identity.keySha256,
  ].join('\u0000');

  it('marks only an expired pending row as safe to fail', () => {
    // The baseline row's own expiry proves the evidence is unchanged; only
    // the clock decides expired versus unexpired.
    const unchanged = new Date('2026-12-20T12:00:00.000Z');
    expect(
      compareIdempotency(
        baseline,
        new Map([[key, { state: 'pending', expiresAt: unchanged }]]),
        new Date('2026-12-20T13:00:00.000Z'),
      )[0]?.outcome,
    ).toBe('expired_pending');
    expect(
      compareIdempotency(
        baseline,
        new Map([[key, { state: 'pending', expiresAt: unchanged }]]),
        NOW,
      )[0]?.outcome,
    ).toBe('unexpired_pending');
  });

  it('treats a pending row with another expiry as unknown, never settled', () => {
    for (const expiresAt of [
      new Date('2026-12-20T11:00:00.000Z'),
      new Date('2026-12-20T13:00:00.000Z'),
    ]) {
      expect(
        compareIdempotency(
          baseline,
          new Map([[key, { state: 'pending', expiresAt }]]),
          new Date('2026-12-20T14:00:00.000Z'),
        )[0]?.outcome,
      ).toBe('expiry_changed');
    }
  });

  it('never rewrites a completed row and reports a missing one as unknown', () => {
    expect(
      compareIdempotency(
        baseline,
        new Map([
          [
            key,
            {
              state: 'completed',
              expiresAt: new Date('2026-12-20T12:00:00.000Z'),
              responseStatus: 200,
            },
          ],
        ]),
        NOW,
      )[0]?.outcome,
      // The baseline row was pending: the provider result landed after the
      // snapshot, so it is exposed as unknown rather than silently filtered.
    ).toBe('completed_after_snapshot');
    expect(compareIdempotency(baseline, new Map(), NOW)[0]?.outcome).toBe(
      'missing',
    );
  });

  it('keeps an equal surviving decisive state quiet and marks a real change', () => {
    const completed = exampleBaseline({
      idempotency: {
        total: 1,
        truncated: false,
        rows: [
          {
            operation: 'writing.task2.grade',
            organizationId: 'org_a',
            actorScope: '',
            keySha256: 'a'.repeat(64),
            state: 'completed',
            expiresAt: '2026-12-20T12:00:00.000Z',
          },
        ],
      },
    });
    const key = ['org_a', 'writing.task2.grade', '', 'a'.repeat(64)].join(
      '\u0000',
    );
    const expiresAt = new Date('2026-12-20T12:00:00.000Z');
    expect(
      compareIdempotency(
        completed,
        new Map([
          [key, { state: 'completed', expiresAt, responseStatus: 200 }],
        ]),
        NOW,
      )[0]?.outcome,
    ).toBe('unchanged');
    expect(
      compareIdempotency(
        completed,
        new Map([[key, { state: 'failed', expiresAt, responseStatus: null }]]),
        NOW,
      )[0]?.outcome,
    ).toBe('state_changed');
    expect(
      compareIdempotency(
        completed,
        new Map([
          [
            key,
            {
              state: 'completed',
              expiresAt: new Date('2026-12-21T12:00:00.000Z'),
              responseStatus: 200,
            },
          ],
        ]),
        NOW,
      )[0]?.outcome,
    ).toBe('expiry_changed');
  });
});

describe('compareUsage', () => {
  it('prints a lost Organization, operation and month as a gap', () => {
    expect(compareUsage(exampleBaseline(), [])).toEqual([
      expect.objectContaining({
        organizationId: 'org_a',
        operation: 'writing.task2.grade',
        month: '2026-12',
        // A missing aggregate is unknown, never zero.
        currentSuccess: null,
      }),
    ]);
  });
});

describe('compareInventory', () => {
  it('proves a missing request row and keeps a truncated count unknown', () => {
    const baseline = exampleBaseline({
      requests: {
        total: 3,
        rows: exampleBaseline().requests.rows,
        truncated: true,
      },
    });
    expect(
      compareInventory(baseline, {
        requests: new Set<string>(),
        dispatchAttempts: new Set<string>(),
      }),
    ).toEqual({
      gaps: [expect.objectContaining({ kind: 'request', id: 'req_1' })],
      unknownCounts: { requests: 2, dispatchAttempts: 0 },
    });
  });
});

describe('sandboxInventory', () => {
  const row = (requestId: string, status: 'reserved' | 'released') => ({
    requestId,
    organizationId: 'org_a',
    monthStart: '2026-12-01',
    pool: 'customer',
    status,
  });
  const sampled = [row('req_1', 'reserved'), row('req_2', 'released')];

  it('counts each status exactly when the sample is complete', () => {
    // A complete sample of two rows: neither status has an unknown tail, so
    // the other status is not "missing" just because it sampled no rows.
    expect(sandboxInventory(sampled, 'reserved', 2)).toMatchObject({
      total: 1,
      rows: [sampled[0]],
      truncated: false,
    });
    expect(sandboxInventory(sampled, 'released', 2)).toMatchObject({
      total: 1,
      rows: [sampled[1]],
      truncated: false,
    });
    expect(
      sandboxInventory([sampled[0] as never], 'released', 1),
    ).toMatchObject({ total: 0, rows: [], truncated: false });
  });

  it('keeps the overall bound when the sample was truncated', () => {
    // Three rows existed, two were read: the tail cannot be split by status.
    expect(sandboxInventory(sampled, 'reserved', 3)).toMatchObject({
      total: 3,
      truncated: true,
    });
    expect(sandboxInventory(sampled, 'released', 3)).toMatchObject({
      total: 3,
      truncated: true,
    });
  });
});
