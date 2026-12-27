import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import { PostgresWebSessionRepository } from './postgres-web-session.repository';

const RENEWAL = {
  tokenHash: 'a'.repeat(64),
  now: new Date('2026-09-19T00:00:00.000Z'),
  ttlMs: 30 * 24 * 60 * 60 * 1000,
  renewalIntervalMs: 60 * 60 * 1000,
};

describe('PostgresWebSessionRepository.renewWebSession', () => {
  it('opens no transaction while the hourly throttle holds', async () => {
    const prisma = new ScriptedPrisma();

    await expect(
      new PostgresWebSessionRepository(prisma.client()).renewWebSession(
        RENEWAL,
      ),
    ).resolves.toBe(false);

    expect(prisma.opened).toBe(0);
  });

  it('renews a due session from the database clock in one transaction', async () => {
    const prisma = new ScriptedPrisma();
    prisma.outside = [{ id: 'wbs_due' }];
    prisma.inside = [[{ id: 'wbs_due' }], { count: 1 }];

    await expect(
      new PostgresWebSessionRepository(prisma.client()).renewWebSession({
        ...RENEWAL,
        now: new Date(RENEWAL.now.getTime() - 60_000),
      }),
    ).resolves.toBe(true);

    expect(prisma.opened).toBe(1);
    expect(prisma.statements.at(-1)?.args[0]).toMatchObject({
      data: {
        expiresAt: new Date(RENEWAL.now.getTime() + RENEWAL.ttlMs),
        lastRenewedAt: RENEWAL.now,
      },
    });
  });
});
