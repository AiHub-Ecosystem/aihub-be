import {
  FakeClient,
  OCTOBER,
  OCTOBER_START,
  asBudgetClient,
  controlPlanePolicy,
  createBudget,
} from '../../../../../../test/support/gateway/sandbox-budget.spec-support';
import { PostgresSandboxDispatchBudget } from './postgres-sandbox-dispatch-budget';

describe('PostgresSandboxDispatchBudget creator-account and pool policy', () => {
  it('refuses when Organizations created by one account reach the aggregate cap', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_other_a: 1, org_other_b: 1 },
    });
    const budget = createBudget(
      asBudgetClient(client),
      () => OCTOBER,
      undefined,
      {
        accountMonthlyLimit: 2,
        controlPlaneRead: controlPlanePolicy(
          'usr_creator',
          [],
          ['org_other_a', 'org_other_b'],
        ),
      },
    );

    await expect(
      budget.reserve({
        organizationId: 'org_current',
        requestId: 'req_account',
      }),
    ).resolves.toBe(false);
    expect(client.created).toEqual([]);
  });

  it('keeps standing and customer pool exhaustion independent', async () => {
    const standingClient = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByPool: { standing: 100 },
    });
    const standingBudget = createBudget(
      asBudgetClient(standingClient),
      () => OCTOBER,
      undefined,
      {
        controlPlaneRead: controlPlanePolicy('usr_standing', [
          'sandbox_standing',
        ]),
      },
    );
    await expect(
      standingBudget.reserve({
        organizationId: 'org_standing',
        requestId: 'req_standing',
      }),
    ).resolves.toBe(false);

    const customerClient = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByPool: { customer: 400 },
    });
    const customerBudget = createBudget(
      asBudgetClient(customerClient),
      () => OCTOBER,
      undefined,
      { controlPlaneRead: controlPlanePolicy('usr_customer') },
    );
    await expect(
      customerBudget.reserve({
        organizationId: 'org_customer',
        requestId: 'req_customer',
      }),
    ).resolves.toBe(false);
  });

  it('returns a retryable internal error when creator policy cannot be read', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });
    const budget = createBudget(
      asBudgetClient(client),
      () => OCTOBER,
      undefined,
      { controlPlaneRead: controlPlanePolicy(null) },
    );

    await expect(
      budget.reserve({
        organizationId: 'org_missing_creator',
        requestId: 'req_policy',
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', retryable: true });
  });
});

describe('Sandbox budget isolation regressions (#443)', () => {
  it.each([
    { standing: true, reservedByPool: { customer: 400, standing: 0 } },
    { standing: false, reservedByPool: { customer: 0, standing: 100 } },
  ])(
    'admits a request when only the other pool is full ($standing)',
    async ({ standing, reservedByPool }) => {
      const client = new FakeClient({
        defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
        reserved: standing ? 400 : 100,
        reservedByPool,
      });
      const budget = createBudget(
        asBudgetClient(client),
        () => OCTOBER,
        undefined,
        {
          controlPlaneRead: controlPlanePolicy(
            'usr_customer',
            standing ? ['sandbox_standing'] : [],
            ['org_customer'],
          ),
        },
      );
      await expect(
        budget.reserve({
          organizationId: 'org_customer',
          requestId: 'independent',
        }),
      ).resolves.toBe(true);
    },
  );

  it('fails closed when the control-plane reader is missing', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });
    const budget = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );
    await expect(
      budget.reserve({
        organizationId: 'org_customer',
        requestId: 'missing-reader',
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', retryable: true });
    expect(client.created).toEqual([]);
  });
});
