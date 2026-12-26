import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { planRestoreApply, restoreStepLabel } from './restore-apply-plan';
import { parseRestoreBaseline } from './restore-baseline-parser';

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

  it('does not reinsert a legacy reservation without its API-key identity', () => {
    const captured = exampleBaseline();
    const reservation = captured.sandbox.reserved.rows[0];
    if (reservation === undefined)
      throw new Error('fixture has no reservation');
    const legacyReservation = {
      requestId: reservation.requestId,
      organizationId: reservation.organizationId,
      monthStart: reservation.monthStart,
      pool: reservation.pool,
      status: reservation.status,
    };
    const legacy = parseRestoreBaseline({
      ...captured,
      sandbox: {
        ...captured.sandbox,
        reserved: {
          ...captured.sandbox.reserved,
          rows: [legacyReservation],
        },
      },
    });

    expect(legacy.sandbox.reserved.rows[0]?.apiKeyId).toBeUndefined();
    expect(
      planRestoreApply(legacy, {
        quota: [],
        sandbox: [
          { kind: 'missing_reservation', requestId: reservation.requestId },
        ],
        idempotency: [],
        billingMissing: [],
      }),
    ).toEqual([]);
  });

  it('labels each step with its canonical, non-sensitive identity', () => {
    const [quota] = planRestoreApply(baseline, {
      quota: [
        {
          organizationId: 'org_a',
          month: '2026-12',
          baseline: 5,
          outcome: 'missing',
        },
      ],
      sandbox: [],
      idempotency: [],
      billingMissing: [],
    });
    expect(quota === undefined ? undefined : restoreStepLabel(quota)).toBe(
      'quota:org_a:2026-12',
    );
    const [idempotency] = planRestoreApply(baseline, {
      quota: [],
      sandbox: [],
      idempotency: [
        {
          record: baseline.idempotency.rows[0] as never,
          currentState: 'pending',
          outcome: 'expired_pending',
        },
      ],
      billingMissing: [],
    });
    expect(
      idempotency === undefined ? undefined : restoreStepLabel(idempotency),
      // The key hash keeps two rows in one scope apart; it stays internal to
      // the baseline and the report never emits it.
    ).toBe(
      `idempotency:${['org_a', 'writing.task2.grade', '', 'a'.repeat(64)].join('\u0000')}`,
    );
  });
});
