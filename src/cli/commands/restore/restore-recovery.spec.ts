import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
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
    reserved: new Set<string>(),
    released: new Set<string>(),
    defaults: new Map<string, number>(),
    overrides: new Map<string, number>(),
  };

  it('lists a missing reservation and a released unit brought back reserved', () => {
    expect(
      compareSandbox(baseline, {
        ...current,
        reserved: new Set(['req_2']),
      }).map((row) => row.kind),
    ).toEqual([
      'missing_reservation',
      'resurrected_released',
      'missing_allowance_default',
      'missing_allowance_override',
    ]);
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
