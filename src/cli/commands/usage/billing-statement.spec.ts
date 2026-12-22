import type { RestoreBaseline } from '@/cli/commands/restore/restore-baseline';
import {
  type BillingStatementRepositoryPort,
  parseBillingMonth,
} from '@/modules/metering/public/billing-statement';
import {
  formatBillingStatement,
  runBillingStatementCommand,
} from './billing-statement';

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

const parse = (line: string): unknown => JSON.parse(line);

function repositoryFailingOn(failing: string): BillingStatementRepositoryPort {
  return {
    snapshot: jest.fn(async () => ({
      usage: [usageRow('org_a'), usageRow('org_b'), usageRow('org_c')],
      adjustments: [],
      closures: [],
      organizations: [],
    })),
    closeMonth: jest.fn(async (_month: unknown, organizationId: string) => {
      if (organizationId === failing) {
        throw new Error('connection terminated: secret-token-xyz');
      }
    }),
  } as unknown as BillingStatementRepositoryPort;
}

async function closeMonth(repository: BillingStatementRepositoryPort) {
  const lines: string[] = [];
  const outcome = await runBillingStatementCommand({
    databaseUrl: 'postgres://unused',
    month: '2026-10',
    closeAs: 'ops-alice',
    repository,
    emit: (line) => lines.push(line),
    now: () => new Date('2026-11-02T00:00:00Z'),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { lines, outcome };
}

describe('billing:statement --close failing partway (#1618)', () => {
  it('names the closed Organizations and the failed one, and keeps the error code', async () => {
    const { lines, outcome } = await closeMonth(repositoryFailingOn('org_c'));

    expect(outcome).toMatchObject({ code: 'BILLING_DATABASE_FAILURE' });
    expect(lines.map(parse)).toEqual([
      {
        event: 'billing_statement_failed',
        month: '2026-10',
        error_code: 'BILLING_DATABASE_FAILURE',
        closed_organizations: ['org_a', 'org_b'],
        failed_organization: 'org_c',
      },
    ]);
  });

  it('reports no closed Organization when the first one fails', async () => {
    const { lines } = await closeMonth(repositoryFailingOn('org_a'));

    expect(parse(lines[0] ?? '{}')).toMatchObject({
      closed_organizations: [],
      failed_organization: 'org_a',
    });
  });

  it('prints Organization ids only: no database text', async () => {
    const { lines } = await closeMonth(repositoryFailingOn('org_b'));

    expect(lines.join('\n')).not.toMatch(/secret-token-xyz|ops-alice/);
  });

  it('lists the closed Organizations without a failed one when only the re-read fails', async () => {
    const repository = {
      snapshot: jest
        .fn()
        .mockResolvedValueOnce({
          usage: [usageRow('org_a'), usageRow('org_b')],
          adjustments: [],
          closures: [],
          organizations: [],
        })
        .mockRejectedValueOnce(new Error('connection terminated')),
      closeMonth: jest.fn(async () => undefined),
    } as unknown as BillingStatementRepositoryPort;

    const { lines } = await closeMonth(repository);

    expect(lines.map(parse)).toEqual([
      {
        event: 'billing_statement_failed',
        month: '2026-10',
        error_code: 'BILLING_DATABASE_FAILURE',
        closed_organizations: ['org_a', 'org_b'],
      },
    ]);
  });

  it('leaves a failure before any close unchanged', async () => {
    const lines: string[] = [];

    await expect(
      runBillingStatementCommand({
        databaseUrl: 'postgres://unused',
        month: '2026-13',
        closeAs: 'ops-alice',
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'BILLING_INVALID_MONTH' });
    expect(lines.map(parse)).toEqual([
      {
        event: 'billing_statement_failed',
        month: '2026-13',
        error_code: 'BILLING_INVALID_MONTH',
      },
    ]);
  });
});

describe('billing:statement --close restore guard scope (#2440)', () => {
  it('guards only the requested month, never a historical baseline Organization', async () => {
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
      readBillingIdentities: jest.fn(async () => ({
        closures: [],
        adjustments: [],
      })),
    } as unknown as BillingStatementRepositoryPort;
    const closure = (organizationId: string, month: string) => ({
      organizationId,
      month,
      operation: 'writing.task2.grade',
      billableRequests: 1,
      adjustmentRequests: 0,
      totalRequests: 1,
      closedBy: 'ops-alice',
      actorSource: 'self_declared_operator',
      closedAt: '2026-10-01T00:00:00.000Z',
    });
    const baseline = {
      billing: {
        closures: [
          closure('org_october', '2026-10'),
          closure('org_september', '2026-09'),
        ],
        adjustments: [],
      },
    } as unknown as RestoreBaseline;

    await runBillingStatementCommand({
      databaseUrl: 'postgres://unused',
      month: '2026-10',
      closeAs: 'ops-alice',
      baseline,
      repository,
      emit: () => undefined,
      now: () => new Date('2026-11-02T00:00:00Z'),
    });

    // The September Organization is not part of this month's close: adding it
    // would create an empty closure for an unrelated Organization.
    expect(closeMonth.mock.calls.map((call) => call[1])).toEqual([
      'org_october',
    ]);
  });
});

describe('formatBillingStatement Hard stop cap (ADR-0260)', () => {
  it('prints the not-billed excess as its own line after the billable lines', () => {
    const lines = formatBillingStatement({
      month: parseBillingMonth('2026-10'),
      lines: [
        {
          organizationId: 'org_a',
          operation: 'writing.task2.grade',
          billableRequests: 2,
          backgroundCompletionRequests: 0,
          adjustmentRequests: 0,
          totalRequests: 2,
          billedUndeliveredRequests: 0,
          quotaUnverified: 0,
          excludedReplays: 0,
          excludedFailures: 0,
          excludedInternal: 0,
          excludedNonProduction: 0,
        },
      ],
      adjustments: [],
      closed: [],
      differences: [],
      overQuota: [
        {
          organizationId: 'org_a',
          quota: 2,
          servedRequests: 3,
          notBilledRequests: 1,
        },
      ],
    });

    expect(lines.map(parse)).toEqual([
      expect.objectContaining({
        event: 'billing_statement_line',
        billable_requests: 2,
      }),
      {
        event: 'billing_statement_over_quota',
        month: '2026-10',
        organization_id: 'org_a',
        quota: 2,
        served_requests: 3,
        not_billed_requests: 1,
      },
      expect.objectContaining({
        event: 'billing_statement_summary',
        not_billed_requests: 1,
      }),
    ]);
  });

  it('prints no over-quota line when nothing was capped', () => {
    const lines = formatBillingStatement({
      month: parseBillingMonth('2026-10'),
      lines: [],
      adjustments: [],
      closed: [],
      differences: [],
      overQuota: [],
    });

    expect(parse(lines[0] ?? '{}')).toMatchObject({
      event: 'billing_statement_summary',
      not_billed_requests: 0,
    });
  });
});
