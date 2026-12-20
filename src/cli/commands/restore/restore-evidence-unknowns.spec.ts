import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply, restoreStepLabel } from './restore-apply-plan';
import {
  boundedUnknownLines,
  settledBaseline,
} from './restore-evidence-unknowns';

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
      settledBaseline(baseline, new Set([appliedLabel(record)])).idempotency
        .rows,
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
      settledBaseline(baseline, new Set([otherKey])).idempotency.rows,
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
