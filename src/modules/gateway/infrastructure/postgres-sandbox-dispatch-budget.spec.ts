import type { PrismaClient } from '@prisma-client/client';

import { PostgresSandboxDispatchBudget } from './postgres-sandbox-dispatch-budget';

type BudgetClient = ConstructorParameters<
  typeof PostgresSandboxDispatchBudget
>[0];

const OCTOBER = new Date('2026-10-13T09:00:00.000Z');
const OCTOBER_START = new Date('2026-10-01T00:00:00.000Z');
const NOVEMBER_START = new Date('2026-11-01T00:00:00.000Z');

interface PolicyRow {
  readonly monthStart: Date;
  readonly allowance: number;
}

interface FakePolicy {
  defaults?: readonly PolicyRow[];
  overrides?: readonly (PolicyRow & { readonly organizationId: string })[];
  reservedByOrganization?: Record<string, number>;
  reservedByKey?: Record<string, number>;
  trialReserved?: number;
  reserved?: number;
  reservedByPool?: Record<string, number>;
  failReads?: boolean;
  held?: readonly {
    requestId: string;
    organizationId: string;
    status: string;
  }[];
}

class FakeClient {
  readonly created: { organizationId: string; requestId: string }[] = [];
  readonly released: string[] = [];
  readonly locks: (string | number)[][] = [];
  readonly storedMonthStarts: Date[] = [];
  readonly declared: unknown[][] = [];

  constructor(private readonly policy: FakePolicy = {}) {}

  async $transaction<T>(work: (tx: FakeClient) => Promise<T>): Promise<T> {
    return work(this);
  }

  /** The Organization setting statement the transaction seam issues first. */
  async $queryRawUnsafe(...parameters: unknown[]): Promise<unknown[]> {
    this.declared.push(parameters);
    return [];
  }

  async $executeRawUnsafe(...parameters: (string | number)[]): Promise<number> {
    this.locks.push(parameters);
    return 0;
  }

  get sandboxAllowanceOverride() {
    return {
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId_monthStart: {
            organizationId: string;
            monthStart: Date;
          };
        };
      }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.overrides?.find(
            (row) =>
              row.organizationId ===
                where.organizationId_monthStart.organizationId &&
              row.monthStart.getTime() ===
                where.organizationId_monthStart.monthStart.getTime(),
          ) ?? null
        );
      },
    };
  }

  get sandboxAllowanceDefault() {
    return {
      findFirst: async ({
        where,
      }: { where: { monthStart: { lte: Date } } }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.defaults
            ?.filter((row) => row.monthStart <= where.monthStart.lte)
            .sort(
              (a, b) => b.monthStart.getTime() - a.monthStart.getTime(),
            )[0] ?? null
        );
      },
    };
  }

  get sandboxDispatchReservation() {
    const count = async ({
      where,
    }: {
      where: {
        status: string;
        monthStart: Date;
        organizationId?: string | { in: string[] };
        pool?: string;
        apiKeyId?: string | { not: null };
      };
    }) => {
      if (this.policy.failReads === true)
        throw new Error('connection terminated');
      if (where.apiKeyId && typeof where.apiKeyId === 'object')
        return this.policy.trialReserved ?? 0;
      if (typeof where.apiKeyId === 'string')
        return this.policy.reservedByKey?.[where.apiKeyId] ?? 0;
      if (where.organizationId === undefined && where.pool !== undefined) {
        return this.policy.reservedByPool?.[where.pool] ?? 0;
      }
      if (where.organizationId === undefined) return this.policy.reserved ?? 0;
      if (typeof where.organizationId === 'object') {
        return where.organizationId.in.reduce(
          (total, organizationId) =>
            total + (this.policy.reservedByOrganization?.[organizationId] ?? 0),
          0,
        );
      }
      return this.policy.reservedByOrganization?.[where.organizationId] ?? 0;
    };
    return {
      count,
      findUnique: async ({ where }: { where: { requestId: string } }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.held?.find((row) => row.requestId === where.requestId) ??
          null
        );
      },
      create: async ({
        data,
      }: {
        data: { organizationId: string; requestId: string; monthStart: Date };
      }) => {
        if (this.policy.failReads === true)
          throw new Error('connection terminated');
        this.created.push({
          organizationId: data.organizationId,
          requestId: data.requestId,
        });
        this.storedMonthStarts.push(data.monthStart);
        return data;
      },
      updateMany: async ({ where }: { where: { requestId: string } }) => {
        this.released.push(where.requestId);
        return { count: 1 };
      },
    };
  }

  async close(): Promise<void> {}
}

/** The fake implements only the delegates the adapter touches. */
function asBudgetClient(client: FakeClient): BudgetClient {
  return client as unknown as BudgetClient;
}

function controlPlanePolicy(
  creatorId: string | null,
  entitlements: readonly string[] = [],
  organizations: readonly string[] = [],
): PrismaClient {
  return {
    organization: {
      findUnique: async () => ({
        createdByUserAccountId: creatorId,
        entitlements: [...entitlements],
      }),
      findMany: async () => organizations.map((id) => ({ id })),
    },
  } as unknown as PrismaClient;
}

describe('PostgresSandboxDispatchBudget allowance policy', () => {
  it('refuses if monthly trial approval expires while reservation locks are held', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });
    let now = OCTOBER;
    const execute = client.$executeRawUnsafe.bind(client);
    client.$executeRawUnsafe = async (...parameters) => {
      if (parameters[1] === 182) now = NOVEMBER_START;
      return execute(...parameters);
    };
    const subject = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => now,
      {
        organizationId: 'org_trial',
        approvedMonth: '2026-10',
      },
    );

    await expect(
      subject.reserve({
        organizationId: 'org_trial',
        requestId: 'req_rollover',
        apiKeyId: 'ak_trial',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(client.created).toEqual([]);
  });

  it('honors an operator override of zero for the trial Organization', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      overrides: [
        {
          monthStart: OCTOBER_START,
          organizationId: 'org_trial',
          allowance: 0,
        },
      ],
    });
    const subject = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
      {
        organizationId: 'org_trial',
        approvedMonth: '2026-10',
      },
    );
    await expect(
      subject.reserve({
        organizationId: 'org_trial',
        requestId: 'req_off',
        apiKeyId: 'ak_trial',
      }),
    ).resolves.toBe(false);
  });

  it('refuses a third trial dispatch even when the Organization has room', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByKey: { ak_trial: 2 },
    });
    const subject = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
      {
        organizationId: 'org_trial',
        approvedMonth: '2026-10',
      },
    );

    await expect(
      subject.reserve({
        organizationId: 'org_trial',
        requestId: 'req_3',
        apiKeyId: 'ak_trial',
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', retryable: false });
    expect(client.created).toEqual([]);
  });

  it('refuses trial dispatch at rollover without approval for the new UTC month', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });
    const subject = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => NOVEMBER_START,
      {
        organizationId: 'org_trial',
        approvedMonth: '2026-10',
      },
    );

    await expect(
      subject.reserve({
        organizationId: 'org_trial',
        requestId: 'req_4',
        apiKeyId: 'ak_trial',
      }),
    ).rejects.toThrow('Sandbox trial is unavailable');
    expect(client.created).toEqual([]);
  });

  // Two values cross a process boundary here: the `YYYYMM` advisory-lock id,
  // and the `monthStart` date stored on the reservation. Renumbering or
  // shifting either splits one month's reservations across two locks, so both
  // are pinned for a fixed instant.
  it('locks and stores the month the quota period names', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });

    await new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    ).reserve({ organizationId: 'org_acme', requestId: 'req_1' });

    expect(client.locks).toEqual([
      ['SELECT pg_advisory_xact_lock($1, $2)', 182, 202610],
    ]);
    expect(client.storedMonthStarts).toEqual([OCTOBER_START]);
    expect(client.declared).toEqual([
      ['SELECT set_config($1, $2, true)', 'aihub.organization_id', 'org_acme'],
    ]);
  });

  it('admits against the persisted default when the Organization has no override', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 4 },
    });

    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).resolves.toBe(true);
    expect(client.created).toEqual([
      { organizationId: 'org_acme', requestId: 'req_1' },
    ]);
  });

  it('refuses the dispatch after the persisted default is consumed', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 5 },
    });

    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).resolves.toBe(false);
    expect(client.created).toEqual([]);
  });

  it('admits a request that already holds its reservation without taking another unit', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 5 },
      held: [
        { requestId: 'sgj_1', organizationId: 'org_acme', status: 'reserved' },
      ],
    });
    const budget = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(
      budget.reserve({ organizationId: 'org_acme', requestId: 'sgj_1' }),
    ).resolves.toBe(true);
    expect(client.created).toEqual([]);
  });

  it('refuses a released or foreign reservation id instead of reusing it', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      held: [
        { requestId: 'sgj_1', organizationId: 'org_acme', status: 'released' },
        { requestId: 'sgj_2', organizationId: 'org_other', status: 'reserved' },
      ],
    });
    const budget = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(
      budget.reserve({ organizationId: 'org_acme', requestId: 'sgj_1' }),
    ).resolves.toBe(false);
    await expect(
      budget.reserve({ organizationId: 'org_acme', requestId: 'sgj_2' }),
    ).resolves.toBe(false);
    expect(client.created).toEqual([]);
  });

  it('lets a month-specific override replace the default for that month', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      overrides: [
        {
          organizationId: 'org_acme',
          monthStart: OCTOBER_START,
          allowance: 7,
        },
      ],
      reservedByOrganization: { org_acme: 6 },
    });

    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).resolves.toBe(true);
  });

  it('treats a zero override as a real allowance, not as missing policy', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      overrides: [
        {
          organizationId: 'org_acme',
          monthStart: OCTOBER_START,
          allowance: 0,
        },
      ],
    });
    const instance = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(
      instance.reserve({ organizationId: 'org_acme', requestId: 'req_1' }),
    ).resolves.toBe(false);
    await expect(instance.allowanceFor('org_acme')).resolves.toMatchObject({
      monthlyLimit: 0,
    });
  });

  it('does not carry an override into a month that has none', async () => {
    const client = new FakeClient({
      defaults: [
        { monthStart: OCTOBER_START, allowance: 25 },
        { monthStart: NOVEMBER_START, allowance: 5 },
      ],
      overrides: [
        {
          organizationId: 'org_acme',
          monthStart: OCTOBER_START,
          allowance: 7,
        },
      ],
      reservedByOrganization: { org_acme: 4 },
    });
    const november = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => new Date('2026-11-02T00:00:00.000Z'),
    );

    await expect(
      november.reserve({ organizationId: 'org_acme', requestId: 'req_2' }),
    ).resolves.toBe(true);
  });

  it('refuses a dispatch rather than admitting one when no default is persisted', async () => {
    const client = new FakeClient({ defaults: [] });

    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).rejects.toThrow('Sandbox allowance policy is unavailable');
    expect(client.created).toEqual([]);
  });

  it('refuses a dispatch rather than admitting one when the policy store is unreadable', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      failReads: true,
    });

    // The store's own failure propagates; what matters is that no reservation
    // is written, because the dispatcher turns any throw into a closed door.
    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).rejects.toThrow('relation unavailable');
    expect(client.created).toEqual([]);
  });

  it('keeps the shared Sandbox ceiling at 500 regardless of an Organization allowance', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reserved: 500,
      reservedByOrganization: { org_acme: 0 },
    });

    await expect(
      new PostgresSandboxDispatchBudget(
        asBudgetClient(client),
        () => OCTOBER,
      ).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).resolves.toBe(false);
  });

  it('reports the current allowance snapshot for validation without reserving anything', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 2 },
      reserved: 490,
    });
    const instance = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(instance.allowanceFor('org_acme')).resolves.toEqual({
      monthlyLimit: 5,
      reserved: 2,
      sharedMonthlyLimit: 500,
      sharedReserved: 490,
    });
    expect(client.created).toEqual([]);
  });

  it('reports an exhausted shared Sandbox cap when the Organization still has allowance', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 0 },
      reserved: 500,
    });
    const instance = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(instance.allowanceFor('org_acme')).resolves.toEqual({
      monthlyLimit: 5,
      reserved: 0,
      sharedMonthlyLimit: 500,
      sharedReserved: 500,
    });
  });

  it('reports no allowance rather than a default one when policy state cannot be read', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      failReads: true,
    });
    const instance = new PostgresSandboxDispatchBudget(
      asBudgetClient(client),
      () => OCTOBER,
    );

    await expect(instance.allowanceFor('org_acme')).resolves.toBeNull();
  });
});

describe('PostgresSandboxDispatchBudget creator-account and pool policy', () => {
  it('refuses when Organizations created by one account reach the aggregate cap', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_other_a: 1, org_other_b: 1 },
    });
    const budget = new PostgresSandboxDispatchBudget(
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
    const standingBudget = new PostgresSandboxDispatchBudget(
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
    const customerBudget = new PostgresSandboxDispatchBudget(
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
    const budget = new PostgresSandboxDispatchBudget(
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
