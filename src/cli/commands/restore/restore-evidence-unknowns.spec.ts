import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply, restoreStepLabel } from './restore-apply-plan';
import { settledBaseline } from './restore-evidence-unknowns';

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
