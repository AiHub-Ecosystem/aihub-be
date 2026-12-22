import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply, restoreStepLabel } from './restore-apply-plan';
import {
  boundedUnknownLines,
  settledBaseline,
} from './restore-evidence-unknowns';
import { idempotencyIdentity } from './restore-recovery';

describe('settledBaseline', () => {
  const baseline = exampleBaseline();
  const record = baseline.idempotency.rows[0];
  if (record === undefined) throw new Error('fixture has no idempotency row');
  // The label an apply really persists, not one the test re-derives.
  function appliedLabel(
    row: (typeof baseline.idempotency.rows)[number],
  ): string {
    const [step] = planRestoreApply(baseline, {
      quota: [],
      sandbox: [],
      idempotency: [
        { record: row, currentState: 'pending', outcome: 'expired_pending' },
      ],
      billingMissing: [],
    });
    if (step === undefined) throw new Error('no idempotency step was planned');
    return restoreStepLabel(step);
  }

  it('drops an idempotency row whose canonical step was applied', () => {
    expect(
      settledBaseline(
        baseline,
        new Set([appliedLabel(record)]),
        new Map([
          [
            idempotencyIdentity(record),
            { state: 'failed', expiresAt: new Date(record.expiresAt) },
          ],
        ]),
      ).idempotency.rows,
    ).toEqual([]);
  });

  it('keeps rows whose step was not applied, including a different key', () => {
    const [other] = planRestoreApply(baseline, {
      quota: [],
      sandbox: [],
      idempotency: [
        {
          record: { ...record, keySha256: 'b'.repeat(64) },
          currentState: 'pending',
          outcome: 'expired_pending',
        },
      ],
      billingMissing: [],
    });
    const otherKey = other === undefined ? '' : restoreStepLabel(other);
    expect(otherKey).not.toBe(appliedLabel(record));
    expect(
      settledBaseline(baseline, new Set([otherKey]), new Map()).idempotency
        .rows,
    ).toEqual([record]);
  });

  it('keeps non-idempotency evidence for comparison with current stores', () => {
    const baseline = exampleBaseline();
    const adjustment = baseline.billing.adjustments[0];
    if (adjustment === undefined) throw new Error('fixture has no adjustment');

    const checked = settledBaseline(
      baseline,
      new Set([
        'quota:org_a:2026-12',
        'sandbox:req_1',
        'closure:org_a:2026-11:writing.task2.grade',
        `adjustment:${adjustment.id}`,
      ]),
      new Map(),
    );

    expect(checked.quota).toEqual(baseline.quota);
    expect(checked.sandbox.reserved.rows).toEqual(
      baseline.sandbox.reserved.rows,
    );
    expect(checked.billing).toEqual(baseline.billing);
  });

  it('keeps an applied idempotency row when its failed state was lost', () => {
    const applied = new Set([appliedLabel(record)]);

    expect(
      settledBaseline(
        baseline,
        applied,
        new Map([
          [
            idempotencyIdentity(record),
            { state: 'pending', expiresAt: new Date(record.expiresAt) },
          ],
        ]),
      ).idempotency.rows,
    ).toEqual([record]);
  });

  it('keeps an applied idempotency row when the failed expiry changed', () => {
    expect(
      settledBaseline(
        baseline,
        new Set([appliedLabel(record)]),
        new Map([
          [
            idempotencyIdentity(record),
            {
              state: 'failed',
              expiresAt: new Date(Date.parse(record.expiresAt) + 1),
            },
          ],
        ]),
      ).idempotency.rows,
    ).toEqual([record]);
  });
});

describe('boundedUnknownLines', () => {
  it('reports no unknown for complete status inventories of one bounded read', () => {
    // Both statuses came from one complete read: each counts only its rows,
    // so the other status is not an unknown tail.
    const baseline = exampleBaseline({
      sandbox: {
        ...exampleBaseline().sandbox,
        reserved: {
          total: 1,
          rows: exampleBaseline().sandbox.reserved.rows,
          truncated: false,
        },
        released: {
          total: 1,
          rows: exampleBaseline().sandbox.released.rows,
          truncated: false,
        },
      },
    });
    expect(boundedUnknownLines(baseline)).toEqual([]);
    const onlyReserved = exampleBaseline({
      sandbox: {
        ...exampleBaseline().sandbox,
        reserved: {
          total: 1,
          rows: exampleBaseline().sandbox.reserved.rows,
          truncated: false,
        },
        released: { total: 0, rows: [], truncated: false },
      },
    });
    expect(boundedUnknownLines(onlyReserved)).toEqual([]);
  });

  it('keeps an explicit truncated tail unknown', () => {
    const baseline = exampleBaseline({
      sandbox: {
        ...exampleBaseline().sandbox,
        reserved: {
          total: 5,
          rows: exampleBaseline().sandbox.reserved.rows,
          truncated: true,
        },
      },
    });
    expect(boundedUnknownLines(baseline)).toEqual([
      expect.stringContaining('"kind":"sandbox_reserved","unknown_rows":4'),
    ]);
  });
});
