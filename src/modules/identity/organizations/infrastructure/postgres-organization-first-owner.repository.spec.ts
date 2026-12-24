import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOrganizationFirstOwnerRepository } from './postgres-organization-first-owner.repository';

const NOW = new Date('2026-09-21T00:00:00.000Z');

function input() {
  return {
    organizationId: 'org_acme',
    ownerUsername: 'owner_user',
    actorUsername: 'operator_alice',
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
  };
}

function script(existing: Record<string, unknown> | null) {
  const prisma = new ScriptedPrisma();
  prisma.inside = [
    undefined,
    [{ id: 'usr_operator' }],
    { id: 'usr_owner' },
    [{ id: 'org_acme' }],
    [],
    existing,
    undefined,
    undefined,
    undefined,
  ];
  return prisma;
}

type FirstOwnerClient = ConstructorParameters<
  typeof PostgresOrganizationFirstOwnerRepository
>[0];

function repositoryOver(prisma: ScriptedPrisma) {
  return new PostgresOrganizationFirstOwnerRepository(
    prisma.client() as unknown as FirstOwnerClient,
  );
}

describe('PostgresOrganizationFirstOwnerRepository Security journal', () => {
  it('writes membership.reactivated when attach-owner reactivates a disabled membership', async () => {
    const prisma = script({ status: 'disabled', role: 'member' });

    await expect(
      repositoryOver(prisma).attachFirstOwner(input()),
    ).resolves.toEqual({ kind: 'attached' });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'membership.reactivated',
        organizationId: 'org_acme',
        userAccountId: 'usr_owner',
        state: { role: 'owner' },
      }),
    ]);
  });

  it('writes nothing when attach-owner creates a new membership', async () => {
    const prisma = script(null);

    await expect(
      repositoryOver(prisma).attachFirstOwner(input()),
    ).resolves.toEqual({ kind: 'attached' });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails attach-owner when the journal insert fails', async () => {
    const prisma = script({ status: 'disabled', role: 'member' });

    await expect(
      new PostgresOrganizationFirstOwnerRepository(
        withFailingSecurityJournal(prisma) as unknown as FirstOwnerClient,
      ).attachFirstOwner(input()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
