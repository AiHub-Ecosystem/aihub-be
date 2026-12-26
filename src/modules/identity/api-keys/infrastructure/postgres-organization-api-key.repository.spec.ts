import type { RequestContext } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOrganizationApiKeyRepository } from './postgres-organization-api-key.repository';

function context(organizationId?: string): RequestContext {
  return createRequestContext({
    requestId: 'req_01J00000000000000000000000',
    receivedAt: new Date('2026-09-21T00:00:00.000Z'),
    deadlineMs: 5_000,
    ...(organizationId === undefined ? {} : { organizationId }),
    scopes: [],
  });
}

const now = new Date('2026-09-21T00:00:00.000Z');

const methods = [
  {
    name: 'createApiKey',
    message: 'Identity API key input is invalid',
    invoke: (
      repository: PostgresOrganizationApiKeyRepository,
      ctx: RequestContext,
    ) =>
      repository.createApiKey({
        context: ctx,
        organizationId: 'org_acme',
        actorUserId: 'usr_actor',
        apiKeyId: 'key_01J00000000000000000000000',
        keyHash: 'a'.repeat(64),
        keyPrefix: 'aik_test',
        name: 'Test key',
        scopes: ['ai-writing:grade'],
        allowedEnvironments: ['production'],
        expiresAt: null,
        requiredEntitlements: ['writing'],
        activeKeyLimit: 5,
        now: () => new Date(),
      }),
  },
  {
    name: 'listApiKeys',
    message: 'Identity API key query is invalid',
    invoke: (
      repository: PostgresOrganizationApiKeyRepository,
      ctx: RequestContext,
    ) =>
      repository.listApiKeys({
        context: ctx,
        organizationId: 'org_acme',
        limit: 100,
      }),
  },
  {
    name: 'rotateApiKey',
    message: 'Identity API key rotation input is invalid',
    invoke: (
      repository: PostgresOrganizationApiKeyRepository,
      ctx: RequestContext,
    ) =>
      repository.rotateApiKey({
        context: ctx,
        organizationId: 'org_acme',
        actorUserId: 'usr_actor',
        apiKeyId: 'key_01J00000000000000000000000',
        replacementId: 'key_01J00000000000000000000001',
        keyHash: 'b'.repeat(64),
        keyPrefix: 'aik_next',
        retiredAllowedEnvironments: ['production'],
        replacementAllowedEnvironments: ['production'],
        rotatedByUsername: 'rotator',
        now: () => now,
      }),
  },
  {
    name: 'revokeApiKey',
    message: 'Identity API key revocation input is invalid',
    invoke: (
      repository: PostgresOrganizationApiKeyRepository,
      ctx: RequestContext,
    ) =>
      repository.revokeApiKey({
        context: ctx,
        organizationId: 'org_acme',
        actorUserId: 'usr_actor',
        apiKeyId: 'key_01J00000000000000000000000',
        now,
      }),
  },
] as const;

describe('PostgresOrganizationApiKeyRepository organization context', () => {
  it.each(methods)(
    '$name requires its Organization context',
    async ({ invoke, message }) => {
      for (const organizationId of [undefined, 'org_other']) {
        const prisma = new ScriptedPrisma();
        const repository = new PostgresOrganizationApiKeyRepository(
          prisma.client(),
        );

        await expect(
          invoke(repository, context(organizationId)),
        ).rejects.toMatchObject({
          message,
        });
        expect(prisma.opened).toBe(0);
        expect(prisma.statements).toHaveLength(0);
      }
    },
  );

  it('maps attribution from nested Prisma relations on listApiKeys', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined, // the Organization setting statement the seam issues first
      [
        {
          id: 'ak_01J00000000000000000000000',
          name: 'Prod key',
          keyPrefix: 'aihub_prod_abcd',
          scopes: ['writing:grade'],
          allowedEnvironments: ['production'],
          status: 'active',
          expiresAt: null,
          lastUsedAt: null,
          createdAt: now,
          createdByAccount: { username: 'alice' },
          lastRotatedByAccount: { username: 'bob' },
        },
        {
          id: 'ak_01J00000000000000000000001',
          name: 'Legacy key',
          keyPrefix: 'aihub_prod_efgh',
          scopes: ['writing:grade'],
          allowedEnvironments: ['production'],
          status: 'active',
          expiresAt: null,
          lastUsedAt: null,
          createdAt: now,
          createdByAccount: null,
          lastRotatedByAccount: null,
        },
      ],
    ];

    const repository = new PostgresOrganizationApiKeyRepository(
      prisma.client(),
    );
    const keys = await repository.listApiKeys({
      context: context('org_acme'),
      organizationId: 'org_acme',
      limit: 100,
    });

    expect(keys).toEqual([
      {
        apiKeyId: 'ak_01J00000000000000000000000',
        name: 'Prod key',
        keyPrefix: 'aihub_prod_abcd',
        scopes: ['writing:grade'],
        allowedEnvironments: ['production'],
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: now,
        createdByUsername: 'alice',
        lastRotatedByUsername: 'bob',
      },
      {
        apiKeyId: 'ak_01J00000000000000000000001',
        name: 'Legacy key',
        keyPrefix: 'aihub_prod_efgh',
        scopes: ['writing:grade'],
        allowedEnvironments: ['production'],
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: now,
        createdByUsername: null,
        lastRotatedByUsername: null,
      },
    ]);
  });
});

const ORGANIZATION_ROW = {
  id: 'org_acme',
  status: 'active',
  entitlements: ['writing'],
};
const CALLER_OWNER_ROW = { role: 'owner', membership_status: 'active' };
const ROTATE_KEY_ROW = {
  key_hash_hex: 'a'.repeat(64),
  name: 'Test key',
  key_prefix: 'aik_test',
  scopes: ['ai-writing:grade'],
  allowed_environments: ['production'],
  status: 'active',
  trial_user_id: null,
  expires_at: null,
  createdByUserId: 'usr_creator',
  createdByUsername: 'creator',
  lastRotatedByUsername: null,
};
const REVOKE_KEY_ROW = {
  key_hash_hex: 'a'.repeat(64),
  id: 'key_01J00000000000000000000000',
  name: 'Test key',
  keyPrefix: 'aik_test',
  scopes: ['ai-writing:grade'],
  allowedEnvironments: ['production'],
  status: 'active',
  expiresAt: null,
  lastUsedAt: null,
  createdAt: now,
  createdByUserId: 'usr_creator',
  createdByUsername: 'creator',
  lastRotatedByUsername: null,
};

function rotateInput() {
  return {
    context: context('org_acme'),
    organizationId: 'org_acme',
    actorUserId: 'usr_actor',
    apiKeyId: 'key_01J00000000000000000000000',
    replacementId: 'key_01J00000000000000000000001',
    keyHash: 'b'.repeat(64),
    keyPrefix: 'aik_next',
    retiredAllowedEnvironments: ['production'],
    replacementAllowedEnvironments: ['production'],
    rotatedByUsername: 'rotator',
    now: () => now,
  };
}

function revokeInput() {
  return {
    context: context('org_acme'),
    organizationId: 'org_acme',
    actorUserId: 'usr_actor',
    apiKeyId: 'key_01J00000000000000000000000',
    now,
  };
}

describe('PostgresOrganizationApiKeyRepository Security journal', () => {
  it('writes api_key.rotated with the retired and replacement key ids', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [ORGANIZATION_ROW],
      [CALLER_OWNER_ROW],
      [ROTATE_KEY_ROW],
      { count: 1 },
      { createdAt: now },
    ];

    await expect(
      new PostgresOrganizationApiKeyRepository(prisma.client()).rotateApiKey(
        rotateInput(),
      ),
    ).resolves.toMatchObject({ kind: 'rotated' });

    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      act: 'api_key.rotated',
      organizationId: 'org_acme',
      userAccountId: null,
      state: {
        apiKeyId: 'key_01J00000000000000000000000',
        replacementId: 'key_01J00000000000000000000001',
      },
    });
    expect(writes[0]?.id).toMatch(/^sj_/);
  });

  it('writes api_key.revoked with the key id', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [ORGANIZATION_ROW],
      [CALLER_OWNER_ROW],
      [REVOKE_KEY_ROW],
      { count: 1 },
    ];

    await expect(
      new PostgresOrganizationApiKeyRepository(prisma.client()).revokeApiKey(
        revokeInput(),
      ),
    ).resolves.toMatchObject({ kind: 'revoked' });

    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      act: 'api_key.revoked',
      organizationId: 'org_acme',
      userAccountId: null,
      state: { apiKeyId: 'key_01J00000000000000000000000' },
    });
  });

  it('writes nothing when revocation finds the key already revoked', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [ORGANIZATION_ROW],
      [CALLER_OWNER_ROW],
      [{ ...REVOKE_KEY_ROW, status: 'revoked' }],
      { count: 0 },
    ];

    await expect(
      new PostgresOrganizationApiKeyRepository(prisma.client()).revokeApiKey(
        revokeInput(),
      ),
    ).resolves.toMatchObject({ kind: 'revoked' });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails rotation when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [ORGANIZATION_ROW],
      [CALLER_OWNER_ROW],
      [ROTATE_KEY_ROW],
      { count: 1 },
      { createdAt: now },
    ];

    await expect(
      new PostgresOrganizationApiKeyRepository(
        withFailingSecurityJournal(prisma),
      ).rotateApiKey(rotateInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fails revocation when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [ORGANIZATION_ROW],
      [CALLER_OWNER_ROW],
      [REVOKE_KEY_ROW],
      { count: 1 },
    ];

    await expect(
      new PostgresOrganizationApiKeyRepository(
        withFailingSecurityJournal(prisma),
      ).revokeApiKey(revokeInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
