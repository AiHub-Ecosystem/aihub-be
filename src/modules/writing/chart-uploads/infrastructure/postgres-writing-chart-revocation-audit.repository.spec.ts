import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { PostgresWritingChartRevocationAuditRepository } from './postgres-writing-chart-revocation-audit.repository';

describe('PostgresWritingChartRevocationAuditRepository', () => {
  it('persists the self-declared source with each operator audit record', async () => {
    const prisma = new ScriptedPrisma();
    const repository = new PostgresWritingChartRevocationAuditRepository(
      prisma.client(),
    );

    await repository.append({
      assetId: 'chart_01J00000000000000000000001',
      actorUserAccountId: 'usr_operator',
      actorSource: 'self_declared_operator',
      occurredAt: new Date('2026-10-19T00:00:00.000Z'),
      phase: 'requested',
      originOutcome: null,
      edgeOutcome: null,
      edgeStatus: null,
    });

    expect(prisma.statements[0]?.args[0]).toMatchObject({
      data: {
        actorSource: 'self_declared_operator',
      },
    });
  });

  it('counts expired events with the strict retention cutoff', async () => {
    const prisma = new ScriptedPrisma();
    prisma.outside = [[{ count: '3' }]];
    const repository = new PostgresWritingChartRevocationAuditRepository(
      prisma.client(),
    );
    const cutoff = new Date('2024-10-19T02:30:00.000Z');

    await expect(repository.countExpired(cutoff)).resolves.toBe(3);

    expect(prisma.statements[0]?.name).toContain('WHERE occurred_at < $1');
    expect(prisma.statements[0]?.args).toEqual([cutoff]);
  });
});
