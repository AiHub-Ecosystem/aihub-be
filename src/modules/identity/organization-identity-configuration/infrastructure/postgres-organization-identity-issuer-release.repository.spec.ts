import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOrganizationIdentityIssuerReleaseRepository } from './postgres-organization-identity-issuer-release.repository';

const NOW = new Date('2026-09-22T12:34:56.000Z');

function input() {
  return {
    organizationId: 'org_acme',
    actorUsername: 'operator_alice',
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
  };
}

function script(
  issuer: string | undefined,
  revision = '8',
  jwksCacheVersion = 2n,
) {
  const prisma = new ScriptedPrisma();
  prisma.inside = [
    undefined,
    [{ id: 'usr_operator' }],
    [{ id: 'org_acme' }],
    issuer === undefined ? [] : [{ issuer }],
    issuer === undefined
      ? undefined
      : [{ issuer, revision, jwks_cache_version: jwksCacheVersion }],
    undefined,
    undefined,
  ];
  return prisma;
}

type ReleaseClient = ConstructorParameters<
  typeof PostgresOrganizationIdentityIssuerReleaseRepository
>[0];

function repositoryOver(prisma: ScriptedPrisma) {
  return new PostgresOrganizationIdentityIssuerReleaseRepository(
    prisma.client() as unknown as ReleaseClient,
  );
}

describe('PostgresOrganizationIdentityIssuerReleaseRepository Security journal', () => {
  it.each<[string, string]>([
    ['a normal issuer', 'https://acme.edu'],
    [
      'an issuer of 2,048 bytes',
      `https://acme.edu/${'a'.repeat(2_048 - 'https://acme.edu/'.length)}`,
    ],
    ['an issuer containing a space', 'https://acme.example/issuer with space'],
  ])('releases and journals %s', async (_description, issuer) => {
    const prisma = script(issuer);

    await expect(
      repositoryOver(prisma).releaseIssuer(input()),
    ).resolves.toEqual({ kind: 'released' });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'organization.identity_issuer_released',
        organizationId: 'org_acme',
        userAccountId: null,
        state: {
          issuer,
          revision: '8',
          jwksCacheVersion: '2',
        },
      }),
    ]);
  });

  it('writes nothing when no issuer is claimed', async () => {
    const prisma = script(undefined);

    await expect(
      repositoryOver(prisma).releaseIssuer(input()),
    ).resolves.toEqual({ kind: 'issuer_unclaimed' });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails issuer release when the journal insert fails', async () => {
    const prisma = script('https://acme.edu');

    await expect(
      new PostgresOrganizationIdentityIssuerReleaseRepository(
        withFailingSecurityJournal(prisma) as unknown as ReleaseClient,
      ).releaseIssuer(input()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
