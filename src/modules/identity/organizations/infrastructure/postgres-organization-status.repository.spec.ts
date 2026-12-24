import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOrganizationStatusRepository } from './postgres-organization-status.repository';

const NOW = new Date('2026-09-21T00:00:00.000Z');

function input(status: 'active' | 'suspended') {
  return {
    organizationId: 'org_acme',
    actorUsername: 'operator_alice',
    status,
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
  };
}

function script(status: 'active' | 'suspended') {
  const prisma = new ScriptedPrisma();
  prisma.inside = [
    undefined,
    [{ id: 'usr_actor' }],
    [{ name: 'Acme', status }],
    [],
    undefined,
    undefined,
    undefined,
  ];
  return prisma;
}

function repositoryOver(prisma: ScriptedPrisma) {
  return new PostgresOrganizationStatusRepository(
    prisma.client(),
    async () => undefined,
  );
}

describe('PostgresOrganizationStatusRepository Security journal', () => {
  it('writes organization.suspended with an empty state', async () => {
    const prisma = script('active');

    await expect(
      repositoryOver(prisma).setOrganizationStatus(input('suspended')),
    ).resolves.toEqual({ kind: 'changed', keyHashes: [] });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'organization.suspended',
        organizationId: 'org_acme',
        userAccountId: null,
        state: {},
      }),
    ]);
  });

  it('writes organization.restored with an empty state', async () => {
    const prisma = script('suspended');

    await expect(
      repositoryOver(prisma).setOrganizationStatus(input('active')),
    ).resolves.toEqual({ kind: 'changed', keyHashes: [] });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'organization.restored',
        organizationId: 'org_acme',
        userAccountId: null,
        state: {},
      }),
    ]);
  });

  it('writes nothing when the status is unchanged', async () => {
    const prisma = script('active');

    await expect(
      repositoryOver(prisma).setOrganizationStatus(input('active')),
    ).resolves.toEqual({ kind: 'unchanged', keyHashes: [] });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails suspension when the journal insert fails', async () => {
    const prisma = script('active');

    await expect(
      new PostgresOrganizationStatusRepository(
        withFailingSecurityJournal(prisma),
        async () => undefined,
      ).setOrganizationStatus(input('suspended')),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fails restore when the journal insert fails', async () => {
    const prisma = script('suspended');

    await expect(
      new PostgresOrganizationStatusRepository(
        withFailingSecurityJournal(prisma),
        async () => undefined,
      ).setOrganizationStatus(input('active')),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
