import {
  organizationIdOf,
  userAccountIdOf,
} from '@/modules/identity/audit/public/organization-audit-event';
import type { OrganizationAuditRecorderPort } from '@/modules/identity/public/organization-audit';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresWritingEmbedConfigRepository } from './postgres-writing-embed-config.repository';

const NOW = new Date('2026-09-21T00:00:00.000Z');
const ORIGIN = 'https://app.example.test';

const auditRecorder: OrganizationAuditRecorderPort = {
  stamp: (
    input,
    actorId,
    occurredAt,
    actorSource = 'self_declared_operator',
  ) => ({
    organizationId: organizationIdOf(input.organizationId),
    actorUserAccountId: userAccountIdOf(actorId),
    actorSource,
    requestId: input.context.requestId,
    occurredAt,
  }),
  record: async () => undefined,
  findActiveAccountId: async () => 'usr_operator',
};

function input() {
  return {
    actorUsername: 'operator_alice',
    organizationId: 'org_acme',
    environment: 'production' as const,
    origin: ORIGIN,
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
  };
}

function repositoryOver(prisma: ScriptedPrisma, client = prisma.client()) {
  return new PostgresWritingEmbedConfigRepository(
    client,
    prisma.client(),
    auditRecorder,
  );
}

describe('PostgresWritingEmbedConfigRepository close', () => {
  it('closes the client through its own close, which also ends the pool', async () => {
    const close = jest.fn(async () => undefined);
    const client = { close } as unknown as ReturnType<ScriptedPrisma['client']>;

    await repositoryOver(new ScriptedPrisma(), client).close();

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('PostgresWritingEmbedConfigRepository Security journal', () => {
  it('writes writing_embed_origin.added with the embed, environment and origin', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [undefined, [{ id: 'org_acme' }], null];

    const result = await repositoryOver(prisma).addOrigin(input());
    expect(result.kind).toBe('added');
    expect(result.kind === 'added' ? result.config.embedId : null).toMatch(
      /^emb_/,
    );

    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      act: 'writing_embed_origin.added',
      organizationId: 'org_acme',
      userAccountId: null,
      state: { environment: 'production', origin: ORIGIN },
    });
    const state = writes[0]?.state as { embedId?: unknown };
    expect(state.embedId).toMatch(/^emb_/);
  });

  it('writes writing_embed_origin.removed with the embed, environment and origin', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'org_acme' }],
      {
        embedId: 'emb_existing',
        organizationId: 'org_acme',
        environment: 'production',
        origins: [ORIGIN, 'https://other.example.test'],
      },
    ];

    await expect(
      repositoryOver(prisma).removeOrigin(input()),
    ).resolves.toMatchObject({ kind: 'removed' });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'writing_embed_origin.removed',
        organizationId: 'org_acme',
        state: {
          embedId: 'emb_existing',
          environment: 'production',
          origin: ORIGIN,
        },
      }),
    ]);
  });

  it('writes nothing when the origin is already present', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'org_acme' }],
      {
        embedId: 'emb_existing',
        organizationId: 'org_acme',
        environment: 'production',
        origins: [ORIGIN],
      },
    ];

    await expect(
      repositoryOver(prisma).addOrigin(input()),
    ).resolves.toMatchObject({ kind: 'already_present' });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails origin addition when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [undefined, [{ id: 'org_acme' }], null];

    await expect(
      repositoryOver(prisma, withFailingSecurityJournal(prisma)).addOrigin(
        input(),
      ),
    ).rejects.toThrow('journal unavailable');
  });

  it('fails origin removal when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'org_acme' }],
      {
        embedId: 'emb_existing',
        organizationId: 'org_acme',
        environment: 'production',
        origins: [ORIGIN],
      },
    ];

    await expect(
      repositoryOver(prisma, withFailingSecurityJournal(prisma)).removeOrigin(
        input(),
      ),
    ).rejects.toThrow('journal unavailable');
  });
});
