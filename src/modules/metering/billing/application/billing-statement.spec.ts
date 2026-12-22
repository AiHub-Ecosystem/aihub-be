import {
  type BillingOrganizationTerms,
  BillingStatementError,
  type BillingStatementRepositoryPort,
  BillingStatementService,
  type BillingUsageRow,
  MAX_BILLING_STATEMENT_ORGANIZATIONS,
  type NewBillingAdjustment,
  buildBillingStatement,
  parseBillingMonth,
} from './billing-statement';

const OCTOBER = parseBillingMonth('2026-10');

function captureError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the action to throw');
}

describe('parseBillingMonth', () => {
  it('bounds a UTC month on both sides', () => {
    expect(OCTOBER).toEqual({
      label: '2026-10',
      from: new Date('2026-10-01T00:00:00.000Z'),
      to: new Date('2026-11-01T00:00:00.000Z'),
    });
    expect(parseBillingMonth('2026-12').to).toEqual(
      new Date('2027-01-01T00:00:00.000Z'),
    );
  });

  it.each(['2026-13', '2026-1', '10-2026', ''])('refuses %p', (raw) => {
    expect(captureError(() => parseBillingMonth(raw))).toMatchObject({
      code: 'BILLING_INVALID_MONTH',
    });
  });

  it('trims its input', () => {
    expect(parseBillingMonth('  2026-10  ').label).toBe('2026-10');
  });
});

describe('buildBillingStatement', () => {
  it('reports only the operations whose closed total no longer matches', () => {
    const statement = buildBillingStatement(
      OCTOBER,
      [
        {
          organizationId: 'org_a',
          operation: 'writing.task2.grade',
          billableResponses: 4,
          billableBackgroundCompletions: 1,
          billedUndeliveredRequests: 1,
          quotaUnverified: 0,
          excludedReplays: 0,
          excludedFailures: 0,
          excludedInternal: 0,
          excludedNonProduction: 0,
        },
      ],
      [],
      [
        {
          organizationId: 'org_a',
          operation: 'writing.task2.grade',
          billableRequests: 5,
          adjustmentRequests: 0,
          totalRequests: 5,
          closedBy: 'op',
          actorSource: 'legacy_unknown',
          closedAt: new Date(0),
        },
        {
          organizationId: 'org_a',
          operation: 'writing.task1.grade',
          billableRequests: 2,
          adjustmentRequests: 0,
          totalRequests: 2,
          closedBy: 'op',
          actorSource: 'legacy_unknown',
          closedAt: new Date(0),
        },
      ],
      [],
    );

    // The undelivered count rides beside the billable total; it changes no
    // amount, so the closed month still matches on totalRequests (ADR-0258).
    expect(statement.lines).toMatchObject([
      {
        operation: 'writing.task2.grade',
        billableRequests: 5,
        totalRequests: 5,
        billedUndeliveredRequests: 1,
      },
    ]);
    expect(statement.differences).toEqual([
      {
        organizationId: 'org_a',
        operation: 'writing.task1.grade',
        closedTotal: 2,
        currentTotal: 0,
      },
    ]);
  });

  it('checks many closed Organizations without rescanning unrelated lines or closures', () => {
    const organizations = Array.from(
      { length: 2_000 },
      (_, index) => `org_${String(index).padStart(4, '0')}`,
    );
    const operations = ['writing.task1.grade', 'writing.task2.grade'];
    const usage = organizations.flatMap((organizationId) =>
      operations.map((operation, index) => ({
        organizationId,
        operation,
        billableResponses: index + 1,
        billableBackgroundCompletions: 0,
        billedUndeliveredRequests: 0,
        quotaUnverified: 0,
        excludedReplays: 0,
        excludedFailures: 0,
        excludedInternal: 0,
        excludedNonProduction: 0,
      })),
    );
    const closures = organizations.flatMap((organizationId) =>
      operations.map((operation, index) => ({
        organizationId,
        operation,
        billableRequests: index + 1,
        adjustmentRequests: 0,
        totalRequests: index + 1,
        closedBy: 'operator',
        actorSource: 'self_declared_operator' as const,
        closedAt: new Date(0),
      })),
    );
    // One deliberate drift and one closure-only line.
    closures[0] = { ...closures[0]!, totalRequests: 99 };
    closures.push({
      ...closures[1]!,
      operation: 'speaking.v2.question-grading',
      billableRequests: 0,
      adjustmentRequests: 0,
      totalRequests: 3,
    });

    const started = performance.now();
    const statement = buildBillingStatement(OCTOBER, usage, [], closures, []);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2_000);
    expect(statement.differences).toEqual([
      {
        organizationId: 'org_0000',
        operation: 'speaking.v2.question-grading',
        closedTotal: 3,
        currentTotal: 0,
      },
      {
        organizationId: 'org_0000',
        operation: 'writing.task1.grade',
        closedTotal: 99,
        currentTotal: 1,
      },
    ]);
    expect(statement.lines).toHaveLength(organizations.length * 2);
  });

  it('refuses a statement beyond its documented Organization bound', () => {
    const usage = Array.from(
      { length: MAX_BILLING_STATEMENT_ORGANIZATIONS + 1 },
      (_, index) => ({
        organizationId: `org_${index}`,
        operation: 'writing.task1.grade',
        billableResponses: 1,
        billableBackgroundCompletions: 0,
        billedUndeliveredRequests: 0,
        quotaUnverified: 0,
        excludedReplays: 0,
        excludedFailures: 0,
        excludedInternal: 0,
        excludedNonProduction: 0,
      }),
    );

    expect(
      captureError(() => buildBillingStatement(OCTOBER, usage, [], [], [])),
    ).toMatchObject({ code: 'BILLING_STATEMENT_TOO_LARGE' });
  });
});

describe('buildBillingStatement Hard stop cap (ADR-0260)', () => {
  const row = (
    operation: string,
    billableResponses: number,
    extra: Partial<BillingUsageRow> = {},
  ): BillingUsageRow => ({
    organizationId: 'org_a',
    operation,
    billableResponses,
    billableBackgroundCompletions: 0,
    billedUndeliveredRequests: 0,
    quotaUnverified: 0,
    excludedReplays: 0,
    excludedFailures: 0,
    excludedInternal: 0,
    excludedNonProduction: 0,
    ...extra,
  });
  const terms = (
    organizationId: string,
    monthlyRequestQuota: number | null,
    hardStopOnQuota: boolean,
  ): BillingOrganizationTerms => ({
    organizationId,
    monthlyRequestQuota,
    hardStopOnQuota,
  });
  const statement = (
    usage: readonly BillingUsageRow[],
    organizations: readonly BillingOrganizationTerms[],
  ) => buildBillingStatement(OCTOBER, usage, [], [], organizations);

  it('caps a Hard stop Organization at its quota across operations and shows the excess', () => {
    const result = statement(
      [row('writing.task1.grade', 2), row('writing.task2.grade', 2)],
      [terms('org_a', 3, true)],
    );

    // One Organization, one month: the second operation gets what is left.
    expect(result.lines).toMatchObject([
      {
        operation: 'writing.task1.grade',
        billableRequests: 2,
        totalRequests: 2,
      },
      {
        operation: 'writing.task2.grade',
        billableRequests: 1,
        totalRequests: 1,
      },
    ]);
    expect(result.overQuota).toEqual([
      {
        organizationId: 'org_a',
        quota: 3,
        servedRequests: 4,
        notBilledRequests: 1,
      },
    ]);
  });

  it('bills an Organization without Hard stop in full, over its quota', () => {
    const result = statement(
      [row('writing.task2.grade', 3)],
      [terms('org_a', 2, false)],
    );

    expect(result.lines).toMatchObject([{ billableRequests: 3 }]);
    expect(result.overQuota).toEqual([]);
  });

  it('bills a Hard stop Organization with a null quota in full', () => {
    const result = statement(
      [row('writing.task2.grade', 3)],
      [terms('org_a', null, true)],
    );

    expect(result.lines).toMatchObject([{ billableRequests: 3 }]);
    expect(result.overQuota).toEqual([]);
  });

  it('reports no excess when a Hard stop Organization is exactly at its quota', () => {
    const result = statement(
      [row('writing.task2.grade', 2)],
      [terms('org_a', 2, true)],
    );

    expect(result.lines).toMatchObject([{ billableRequests: 2 }]);
    expect(result.overQuota).toEqual([]);
  });

  it('counts background completions and quota_unverified usage before the cap', () => {
    const result = statement(
      [
        row('writing.task2.grade', 1, {
          billableBackgroundCompletions: 1,
          quotaUnverified: 1,
        }),
      ],
      [terms('org_a', 1, true)],
    );

    // The audit counts describe what was served; billable is what remains.
    expect(result.lines).toMatchObject([
      {
        billableRequests: 1,
        backgroundCompletionRequests: 1,
        quotaUnverified: 1,
      },
    ]);
    expect(result.overQuota).toMatchObject([{ notBilledRequests: 1 }]);
  });

  it('bills nothing when the quota is zero', () => {
    const result = statement(
      [row('writing.task2.grade', 2)],
      [terms('org_a', 0, true)],
    );

    expect(result.lines).toMatchObject([
      { billableRequests: 0, totalRequests: 0 },
    ]);
    expect(result.overQuota).toMatchObject([{ servedRequests: 2 }]);
  });

  it('adds an adjustment after the cap', () => {
    const result = buildBillingStatement(
      OCTOBER,
      [row('writing.task2.grade', 3)],
      [
        {
          id: 'badj_01J00000000000000000000001',
          organizationId: 'org_a',
          operation: 'writing.task2.grade',
          requests: -1,
          reason: 'disputed',
          corrects: { requestIds: ['req_1'] },
          actor: 'op',
          actorSource: 'self_declared_operator',
          createdAt: new Date(0),
        },
      ],
      [],
      [terms('org_a', 2, true)],
    );

    expect(result.lines).toMatchObject([
      { billableRequests: 2, adjustmentRequests: -1, totalRequests: 1 },
    ]);
  });
});

describe('BillingStatementService.statement close', () => {
  const usageRow = (organizationId: string) => ({
    organizationId,
    operation: 'writing.task2.grade',
    billableResponses: 2,
    billableBackgroundCompletions: 0,
    billedUndeliveredRequests: 0,
    quotaUnverified: 0,
    excludedReplays: 0,
    excludedFailures: 0,
    excludedInternal: 0,
    excludedNonProduction: 0,
  });
  const closure = (organizationId: string) => ({
    organizationId,
    operation: 'writing.task2.grade',
    billableRequests: 2,
    adjustmentRequests: 0,
    totalRequests: 2,
    closedBy: 'op',
    actorSource: 'legacy_unknown' as const,
    closedAt: new Date(0),
  });
  const now = new Date('2026-11-02T00:00:00Z');

  it('closes each open Organization once and skips a closed one', async () => {
    const closeMonth = jest.fn(
      async (
        _month: unknown,
        _organizationId: string,
        _actor: string,
        _decide: unknown,
      ) => undefined,
    );
    const repository = {
      snapshot: jest.fn(async () => ({
        usage: [usageRow('org_a'), usageRow('org_b')],
        adjustments: [],
        closures: [closure('org_a')],
        organizations: [],
      })),
      closeMonth,
    } as unknown as BillingStatementRepositoryPort;

    await new BillingStatementService(repository).statement({
      month: OCTOBER,
      closeAs: 'op',
      now,
    });

    expect(closeMonth.mock.calls.map((call) => call[1])).toEqual(['org_b']);
  });

  it('closes and guards an Organization whose usage lines are all gone', async () => {
    const guard = jest.fn(async () => undefined);
    const closeMonth = jest.fn(
      async (
        _month: unknown,
        _organizationId: string,
        _actor: string,
        _decide: unknown,
        _guard: unknown,
      ) => undefined,
    );
    const repository = {
      snapshot: jest.fn(async () => ({
        usage: [],
        adjustments: [],
        closures: [],
        organizations: [],
      })),
      closeMonth,
    } as unknown as BillingStatementRepositoryPort;

    await new BillingStatementService(repository).statement({
      month: OCTOBER,
      closeAs: 'op',
      // No usage line survives for org_a, but the baseline covers it.
      guardOrganizations: ['org_a'],
      guard,
      now,
    });

    expect(closeMonth.mock.calls.map((call) => call[1])).toEqual(['org_a']);
    // The guard is what refuses a missing baseline row, so it must run.
    expect(closeMonth.mock.calls[0]?.[4]).toBe(guard);
  });

  it('decides on the locked snapshot: lines to store unless a closure exists', async () => {
    const closeMonth = jest.fn(
      async (
        _month: unknown,
        _organizationId: string,
        _actor: string,
        _decide: (snapshot: {
          usage: unknown[];
          adjustments: unknown[];
          closures: unknown[];
          organizations: unknown[];
        }) => readonly unknown[],
      ) => undefined,
    );
    const repository = {
      snapshot: jest.fn(async () => ({
        usage: [usageRow('org_b')],
        adjustments: [],
        closures: [],
        organizations: [],
      })),
      closeMonth,
    } as unknown as BillingStatementRepositoryPort;
    await new BillingStatementService(repository).statement({
      month: OCTOBER,
      closeAs: 'op',
      now,
    });
    const decide = closeMonth.mock.calls[0]?.[3];

    expect(
      decide?.({
        usage: [usageRow('org_b')],
        adjustments: [],
        closures: [],
        organizations: [],
      }),
    ).toMatchObject([{ organizationId: 'org_b', totalRequests: 2 }]);
    expect(
      decide?.({
        usage: [usageRow('org_b')],
        adjustments: [],
        closures: [closure('org_b')],
        organizations: [],
      }),
    ).toEqual([]);
  });

  describe('when a close fails partway (#1618)', () => {
    let attempts: string[] = [];
    beforeEach(() => {
      attempts = [];
    });
    function repositoryFailingOn(failing: string, error: unknown) {
      return {
        snapshot: jest.fn(async () => ({
          usage: [usageRow('org_a'), usageRow('org_b'), usageRow('org_c')],
          adjustments: [],
          closures: [],
          organizations: [],
        })),
        closeMonth: jest.fn(async (_month: unknown, organizationId: string) => {
          attempts.push(organizationId);
          if (organizationId === failing) throw error;
        }),
      } as unknown as BillingStatementRepositoryPort;
    }
    const close = (repository: BillingStatementRepositoryPort) =>
      new BillingStatementService(repository).statement({
        month: OCTOBER,
        closeAs: 'op',
        now,
      });

    it('names the Organizations already closed and the one that failed, and stops', async () => {
      const repository = repositoryFailingOn(
        'org_b',
        new Error('connection terminated: secret-token-xyz'),
      );

      const error = await close(repository).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: 'BILLING_DATABASE_FAILURE',
        progress: { closed: ['org_a'], failed: 'org_b' },
      });
      expect(attempts).toEqual(['org_a', 'org_b']);
      expect(String((error as Error).message)).not.toContain(
        'secret-token-xyz',
      );
    });

    it('reports that none were closed when the first Organization fails', async () => {
      const error = await close(
        repositoryFailingOn('org_a', new Error('boom')),
      ).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: 'BILLING_DATABASE_FAILURE',
        progress: { closed: [], failed: 'org_a' },
      });
    });

    it('keeps the code of an expected billing error', async () => {
      const error = await close(
        repositoryFailingOn(
          'org_c',
          new BillingStatementError('BILLING_MONTH_CLOSED', 'closed'),
        ),
      ).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: 'BILLING_MONTH_CLOSED',
        progress: { closed: ['org_a', 'org_b'], failed: 'org_c' },
      });
    });

    it('still names every closed Organization when only the final re-read fails', async () => {
      const snapshot = jest
        .fn()
        .mockResolvedValueOnce({
          usage: [usageRow('org_a'), usageRow('org_b')],
          adjustments: [],
          closures: [],
          organizations: [],
        })
        .mockRejectedValueOnce(new Error('connection terminated'));
      const error = await close({
        snapshot,
        closeMonth: jest.fn(async () => undefined),
      } as unknown as BillingStatementRepositoryPort).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: 'BILLING_DATABASE_FAILURE',
        progress: { closed: ['org_a', 'org_b'] },
      });
      expect(error).not.toHaveProperty('progress.failed');
    });

    it('carries no progress when the failure precedes any close', async () => {
      const error = await new BillingStatementService({
        snapshot: jest.fn(async () => {
          throw new Error('boom');
        }),
      } as unknown as BillingStatementRepositoryPort)
        .statement({ month: OCTOBER, closeAs: 'op', now })
        .catch((e: unknown) => e);

      expect(error).not.toHaveProperty('progress');
    });
  });

  it('refuses to close a month that has not ended', async () => {
    await expect(
      new BillingStatementService(
        {} as BillingStatementRepositoryPort,
      ).statement({
        month: OCTOBER,
        closeAs: 'op',
        now: new Date('2026-10-31T23:00:00Z'),
      }),
    ).rejects.toMatchObject({ code: 'BILLING_MONTH_NOT_ENDED' });
  });
});

describe('BillingStatementService.adjust', () => {
  const repository = {
    addAdjustment: jest.fn(async (adjustment: NewBillingAdjustment) => ({
      status: 'created' as const,
      adjustment,
    })),
  } as unknown as BillingStatementRepositoryPort;
  const valid = {
    id: 'badj_01J00000000000000000000001',
    organizationId: 'org_a',
    month: OCTOBER,
    operation: 'writing.task2.grade',
    requests: -2,
    reason: 'disputed',
    corrects: { requestIds: ['req_1'] },
    actor: 'op',
  };

  it.each([
    ['an invalid adjustment id', { id: 'badj_invalid' }],
    ['a zero count', { requests: 0 }],
    ['a fractional count', { requests: 1.5 }],
    ['no reason', { reason: ' ' }],
    ['no request ids', { corrects: { requestIds: [] } }],
    [
      'an empty period',
      { corrects: { period: { from: '2026-10-02', to: '2026-10-02' } } },
    ],
  ])('refuses %s', async (_label, change) => {
    await expect(
      new BillingStatementService(repository).adjust({ ...valid, ...change }),
    ).rejects.toMatchObject({ code: 'BILLING_INVALID_ADJUSTMENT' });
  });

  it('returns reused for an identical durable adjustment', async () => {
    const reusedRepository = {
      addAdjustment: jest.fn(async (adjustment: NewBillingAdjustment) => ({
        status: 'existing' as const,
        adjustment,
      })),
    } as unknown as BillingStatementRepositoryPort;

    await expect(
      new BillingStatementService(reusedRepository).adjust(valid),
    ).resolves.toBe('reused');
  });

  it('refuses a different payload under an existing adjustment id', async () => {
    const reusedRepository = {
      addAdjustment: jest.fn(async () => ({
        status: 'existing' as const,
        adjustment: valid,
      })),
    } as unknown as BillingStatementRepositoryPort;

    await expect(
      new BillingStatementService(reusedRepository).adjust({
        ...valid,
        requests: -3,
      }),
    ).rejects.toMatchObject({
      code: 'BILLING_INVALID_ADJUSTMENT',
      message: 'adjustment id was reused with different values',
    });
  });
});
