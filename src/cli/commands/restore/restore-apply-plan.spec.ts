import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply } from './restore-apply-plan';

const baseline = exampleBaseline();

describe('planRestoreApply', () => {
  it('orders quota, Sandbox and billing steps and skips preserved counters', () => {
    const steps = planRestoreApply(baseline, {
      quota: [
        {
          organizationId: 'org_a',
          month: '2026-12',
          baseline: 5,
          outcome: 'missing',
        },
        {
          organizationId: 'org_b',
          month: '2026-12',
          baseline: 1,
          outcome: 'preserved',
        },
      ],
      sandbox: [{ kind: 'missing_reservation', requestId: 'req_1' }],
      idempotency: [
        {
          record: baseline.idempotency.rows[0] as never,
          currentState: 'pending',
          outcome: 'expired_pending',
        },
        {
          record: baseline.idempotency.rows[0] as never,
          currentState: 'pending',
          outcome: 'unexpired_pending',
        },
      ],
      billingMissing: [
        {
          kind: 'closure',
          organizationId: 'org_a',
          month: '2026-11',
          operation: 'writing.task2.grade',
        },
        {
          kind: 'adjustment',
          organizationId: 'org_a',
          month: '2026-11',
          id: baseline.billing.adjustments[0]?.id ?? '',
        },
      ],
    });

    expect(steps.map((step) => step.kind)).toEqual([
      'quota',
      'sandbox_reservation',
      'idempotency_failed',
      'billing_closure',
      'billing_adjustment',
    ]);
  });

  it('plans no usage step: the lost window stays unknown', () => {
    expect(
      planRestoreApply(baseline, {
        quota: [],
        sandbox: [],
        idempotency: [],
        billingMissing: [],
      }),
    ).toEqual([]);
  });
});
