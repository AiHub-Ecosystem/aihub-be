import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOperatorApiKeyRepository } from './postgres-operator-api-key.repository';

type OperatorApiKeyClient = ConstructorParameters<
  typeof PostgresOperatorApiKeyRepository
>[0];

const NOW = new Date('2026-09-21T00:00:00.000Z');

const ACTIVE_KEY_ROW = {
  organization_id: 'org_acme',
  hash_hex: 'a'.repeat(64),
  name: 'Leaked key',
  key_prefix: 'aik_live',
  status: 'active',
};

function input() {
  return {
    apiKeyId: 'key_01J00000000000000000000000',
    actorUsername: 'operator_alice',
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
  };
}

function repositoryOver(prisma: ScriptedPrisma) {
  return new PostgresOperatorApiKeyRepository(
    prisma.client() as unknown as OperatorApiKeyClient,
  );
}

describe('PostgresOperatorApiKeyRepository Security journal', () => {
  it('writes api_key.revoked with the Organization and key id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [[{ id: 'usr_actor' }], [ACTIVE_KEY_ROW], { count: 1 }];

    await expect(repositoryOver(prisma).revokeApiKey(input())).resolves.toEqual(
      { kind: 'revoked', keyHash: 'a'.repeat(64) },
    );

    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      act: 'api_key.revoked',
      organizationId: 'org_acme',
      userAccountId: null,
      state: { apiKeyId: 'key_01J00000000000000000000000' },
    });
  });

  it('writes nothing when the key is already revoked', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ id: 'usr_actor' }],
      [{ ...ACTIVE_KEY_ROW, status: 'revoked' }],
    ];

    await expect(repositoryOver(prisma).revokeApiKey(input())).resolves.toEqual(
      { kind: 'unchanged', keyHash: 'a'.repeat(64) },
    );
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails revocation when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [[{ id: 'usr_actor' }], [ACTIVE_KEY_ROW], { count: 1 }];

    await expect(
      new PostgresOperatorApiKeyRepository(
        withFailingSecurityJournal(prisma) as unknown as OperatorApiKeyClient,
      ).revokeApiKey(input()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
