import { parseBillingMonth } from '@/modules/metering/billing/application/billing-statement';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { PostgresBillingStatementRepository } from './postgres-billing-statement.repository';

const line = {
  organizationId: 'org_acme',
  operation: 'writing.task2.grade',
  billableRequests: 3,
  backgroundCompletionRequests: 0,
  adjustmentRequests: 0,
  totalRequests: 3,
  billedUndeliveredRequests: 0,
  quotaUnverified: 0,
  excludedReplays: 0,
  excludedFailures: 0,
  excludedInternal: 0,
  excludedNonProduction: 0,
};

function repositoryFor(scripted: ScriptedPrisma) {
  return new PostgresBillingStatementRepository(
    scripted.client(),
    async () => [],
  );
}

describe('PostgresBillingStatementRepository actor provenance', () => {
  it('reads legacy and self-declared sources from the durable audit rows', async () => {
    const scripted = new ScriptedPrisma();
    scripted.inside = [
      [],
      [
        {
          id: 'badj_01J00000000000000000000001',
          organization_id: 'org_acme',
          operation: 'writing.task2.grade',
          requests: -2,
          reason: 'disputed request',
          corrects: { request_ids: ['req_1'] },
          actor: 'ops-alice',
          actor_source: 'self_declared_operator',
          created_at: new Date('2026-11-01T00:00:00.000Z'),
        },
      ],
      [
        {
          organization_id: 'org_acme',
          operation: 'writing.task2.grade',
          billable_requests: 3,
          adjustment_requests: -2,
          total_requests: 1,
          closed_by: 'ops-alice',
          actor_source: 'legacy_unknown',
          closed_at: new Date('2026-11-01T00:00:00.000Z'),
        },
      ],
      [],
    ];

    const snapshot = await repositoryFor(scripted).snapshot(
      parseBillingMonth('2026-10'),
      undefined,
    );

    expect(snapshot.adjustments).toMatchObject([
      { actorSource: 'self_declared_operator' },
    ]);
    expect(snapshot.closures).toMatchObject([
      { actorSource: 'legacy_unknown' },
    ]);
    expect(scripted.statements[1]?.name).toContain('actor_source');
    expect(scripted.statements[2]?.name).toContain('actor_source');
    expect(scripted.statements[3]?.name).toContain('organizations');
  });

  it('writes self-declared provenance for adjustment and month-close actors', async () => {
    const scripted = new ScriptedPrisma();
    const repository = repositoryFor(scripted);
    const month = parseBillingMonth('2026-10');

    await repository.closeMonth(month, 'org_acme', 'ops-alice', () => [line]);
    await repository.addAdjustment({
      id: 'badj_01J00000000000000000000001',
      organizationId: 'org_acme',
      month,
      operation: 'writing.task2.grade',
      requests: -1,
      reason: 'disputed request',
      corrects: { requestIds: ['req_1'] },
      actor: 'ops-alice',
    });

    const closure = scripted.statements.find(
      ({ name }) => name === 'billingMonthClosure.createMany',
    );
    const adjustment = scripted.statements.find(
      ({ name }) => name === 'billingAdjustment.createMany',
    );
    expect(closure?.args[0]).toMatchObject({
      data: [
        expect.objectContaining({ actorSource: 'self_declared_operator' }),
      ],
    });
    expect(adjustment?.args[0]).toMatchObject({
      data: [
        expect.objectContaining({ actorSource: 'self_declared_operator' }),
      ],
      skipDuplicates: true,
    });
  });
});

describe('PostgresBillingStatementRepository month lock and snapshot (#999)', () => {
  const month = parseBillingMonth('2026-10');

  it('reads a statement in one REPEATABLE READ transaction', async () => {
    const scripted = new ScriptedPrisma();

    await repositoryFor(scripted).snapshot(month, 'org_acme');

    expect(scripted.transactionOptions).toHaveLength(1);
    expect(scripted.transactionOptions[0]).toMatchObject({
      isolationLevel: 'RepeatableRead',
    });
    expect(scripted.statements).toHaveLength(4);
    expect(scripted.statements.every(({ name }) => name.startsWith('\n'))).toBe(
      true,
    );
  });

  it('closes a month under the month lock, before reading and until it writes', async () => {
    const scripted = new ScriptedPrisma();
    let decided = false;

    await repositoryFor(scripted).closeMonth(
      month,
      'org_acme',
      'ops-alice',
      () => {
        decided = true;
        return [line];
      },
    );

    const names = scripted.statements.map(({ name }) => name);
    expect(scripted.transactionOptions[0]).toMatchObject({
      isolationLevel: 'ReadCommitted',
    });
    expect(names[0]).toContain('pg_advisory_xact_lock');
    expect(names.slice(1, 5).every((name) => name.startsWith('\n'))).toBe(true);
    expect(decided).toBe(true);
    expect(names.at(-1)).toBe('billingMonthClosure.createMany');
  });

  it('writes nothing when the Organization is already closed', async () => {
    const scripted = new ScriptedPrisma();

    await repositoryFor(scripted).closeMonth(
      month,
      'org_acme',
      'ops-alice',
      () => [],
    );

    expect(
      scripted.statements.some(
        ({ name }) => name === 'billingMonthClosure.createMany',
      ),
    ).toBe(false);
  });

  it('adjusts under the same month lock, across its closed-month check and insert', async () => {
    const scripted = new ScriptedPrisma();

    await repositoryFor(scripted).addAdjustment({
      id: 'badj_01J00000000000000000000001',
      organizationId: 'org_acme',
      month,
      operation: 'writing.task2.grade',
      requests: -1,
      reason: 'disputed request',
      corrects: { requestIds: ['req_1'] },
      actor: 'ops-alice',
    });

    const names = scripted.statements.map(({ name }) => name);
    expect(scripted.transactionOptions[0]).toMatchObject({
      isolationLevel: 'ReadCommitted',
    });
    expect(names[0]).toContain('pg_advisory_xact_lock');
    expect(names.indexOf('billingAdjustment.findUnique')).toBeGreaterThan(0);
    expect(names.indexOf('billingMonthClosure.aggregate')).toBeGreaterThan(
      names.indexOf('billingAdjustment.findUnique'),
    );
    expect(names.at(-1)).toBe('billingAdjustment.createMany');
  });
});
