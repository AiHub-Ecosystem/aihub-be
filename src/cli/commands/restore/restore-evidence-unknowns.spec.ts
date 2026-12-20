import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { settledBaseline } from './restore-evidence-unknowns';
import { idempotencyIdentity } from './restore-recovery';

describe('settledBaseline', () => {
  const baseline = exampleBaseline();
  const record = baseline.idempotency.rows[0];
  if (record === undefined) throw new Error('fixture has no idempotency row');
  const label = `idempotency:${idempotencyIdentity(record)}`;

  it('drops an idempotency row whose canonical step was applied', () => {
    expect(
      settledBaseline(baseline, new Set([label])).idempotency.rows,
    ).toEqual([]);
  });

  it('keeps rows whose step was not applied, including a different key', () => {
    const otherKey = `idempotency:${idempotencyIdentity({
      ...record,
      keySha256: 'b'.repeat(64),
    })}`;
    expect(
      settledBaseline(baseline, new Set([otherKey])).idempotency.rows,
    ).toEqual([record]);
  });
});
