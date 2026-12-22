import {
  FakeClient,
  NOVEMBER_START,
  OCTOBER,
  OCTOBER_START,
  asBudgetClient,
  createBudget,
} from '../../../../../../test/support/gateway/sandbox-budget.spec-support';

describe('PostgresSandboxDispatchBudget allowance policy', () => {
  it.each([
    ['after waiting on admission locks', 1],
    ['immediately before returning the held outcome', 2],
  ])('rechecks the UTC month %s', async (_boundary, oldMonthReads) => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      overrides: [
        {
          monthStart: NOVEMBER_START,
          organizationId: 'org_acme',
          allowance: 0,
        },
      ],
      held: [
        {
          requestId: 'job',
          organizationId: 'org_acme',
          status: 'reserved',
          monthStart: OCTOBER_START,
        },
      ],
    });
    let clockReads = 0;
    const subject = createBudget(asBudgetClient(client), () =>
      ++clockReads <= oldMonthReads ? OCTOBER : NOVEMBER_START,
    );

    await expect(
      subject.reserve({ organizationId: 'org_acme', requestId: 'job' }),
    ).resolves.toBe(false);
    expect(client.released).toEqual(['job']);
    expect(client.created).toEqual([]);
  });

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
    const subject = createBudget(asBudgetClient(client), () => now, {
      organizationId: 'org_trial',
      approvedMonth: '2026-10',
    });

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
    const subject = createBudget(asBudgetClient(client), () => OCTOBER, {
      organizationId: 'org_trial',
      approvedMonth: '2026-10',
    });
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
    const subject = createBudget(asBudgetClient(client), () => OCTOBER, {
      organizationId: 'org_trial',
      approvedMonth: '2026-10',
    });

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
    const subject = createBudget(asBudgetClient(client), () => NOVEMBER_START, {
      organizationId: 'org_trial',
      approvedMonth: '2026-10',
    });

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

    await createBudget(asBudgetClient(client), () => OCTOBER).reserve({
      organizationId: 'org_acme',
      requestId: 'req_1',
    });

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
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
        organizationId: 'org_acme',
        requestId: 'req_1',
      }),
    ).resolves.toBe(true);
    expect(client.created).toEqual([
      { organizationId: 'org_acme', requestId: 'req_1', pool: 'customer' },
    ]);
  });

  it('refuses the dispatch after the persisted default is consumed', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 5 },
    });

    await expect(
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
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
        {
          requestId: 'sgj_1',
          organizationId: 'org_acme',
          status: 'reserved',
          monthStart: OCTOBER_START,
        },
      ],
    });
    const budget = createBudget(asBudgetClient(client), () => OCTOBER);

    await expect(
      budget.reserve({ organizationId: 'org_acme', requestId: 'sgj_1' }),
    ).resolves.toBe(true);
    expect(client.created).toEqual([]);
  });

  it('refuses a released or foreign reservation id instead of reusing it', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      held: [
        {
          requestId: 'sgj_1',
          organizationId: 'org_acme',
          status: 'released',
          monthStart: OCTOBER_START,
        },
        {
          requestId: 'sgj_2',
          organizationId: 'org_other',
          status: 'reserved',
          monthStart: OCTOBER_START,
        },
      ],
    });
    const budget = createBudget(asBudgetClient(client), () => OCTOBER);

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
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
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
    const instance = createBudget(asBudgetClient(client), () => OCTOBER);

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
    const november = createBudget(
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
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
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
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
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
      createBudget(asBudgetClient(client), () => OCTOBER).reserve({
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
    const instance = createBudget(asBudgetClient(client), () => OCTOBER);

    await expect(instance.allowanceFor('org_acme')).resolves.toEqual({
      monthlyLimit: 5,
      reserved: 2,
      sharedMonthlyLimit: 500,
      sharedReserved: 490,
    });
    expect(client.created).toEqual([]);
  });

  it('checks trial approval against the requested historical month', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
    });
    const instance = createBudget(
      asBudgetClient(client),
      () => NOVEMBER_START,
      {
        organizationId: 'org_trial',
        approvedMonth: '2026-10',
      },
    );

    await expect(
      instance.allowanceFor('org_trial', OCTOBER_START),
    ).resolves.toMatchObject({ monthlyLimit: 5 });
    await expect(instance.allowanceFor('org_trial')).resolves.toBeNull();
    expect(client.created).toEqual([]);
  });

  it('reports an exhausted shared Sandbox cap when the Organization still has allowance', async () => {
    const client = new FakeClient({
      defaults: [{ monthStart: OCTOBER_START, allowance: 5 }],
      reservedByOrganization: { org_acme: 0 },
      reserved: 500,
    });
    const instance = createBudget(asBudgetClient(client), () => OCTOBER);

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
    const instance = createBudget(asBudgetClient(client), () => OCTOBER);

    await expect(instance.allowanceFor('org_acme')).resolves.toBeNull();
  });
});
