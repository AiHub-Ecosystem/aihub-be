import { createRequestContext } from '@/common/request-context/request-context.factory';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresOperatorOrganizationIdentityConfigRepository } from './postgres-operator-organization-identity-config.repository';
import {
  PostgresOrganizationIdentityConfigRepository,
  identityConfigFromRow,
  storedIdentityConfigFromRow,
} from './postgres-organization-identity-config.repository';

const row = {
  organizationId: 'org_acme',
  issuer: 'https://acme.edu',
  jwksUrl: 'https://acme.edu/.well-known/jwks.json',
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256', 'ES256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
  jwksCacheVersion: 1n,
  updatedAt: new Date('2026-09-22T12:34:56.000Z'),
  revision: 7n,
};

describe('Organization identity configuration read capacity', () => {
  it('reads assertion configuration through admission while owner reads use general capacity', async () => {
    const writer = new ScriptedPrisma();
    const general = new ScriptedPrisma();
    const admission = new ScriptedPrisma();
    general.inside = [undefined, { ...row, status: 'disabled' }];
    admission.inside = [undefined, row];
    const repository = new PostgresOrganizationIdentityConfigRepository(
      writer.client(),
      general.client(),
      admission.client(),
    );

    await expect(
      repository.findActiveByOrganizationId('org_acme'),
    ).resolves.toMatchObject({ status: 'active' });
    expect(admission.opened).toBe(1);
    expect(general.opened).toBe(0);

    await expect(
      repository.findByOrganizationId('org_acme'),
    ).resolves.toMatchObject({ status: 'disabled', revision: '7' });
    expect(general.opened).toBe(1);
    expect(admission.opened).toBe(1);
    expect(writer.opened).toBe(0);
  });
});

describe('identityConfigFromRow', () => {
  it('maps the stored settings an Organization signed assertions against', () => {
    expect(identityConfigFromRow(row)).toEqual({
      organizationId: 'org_acme',
      jwksCacheVersion: '1',
      issuer: 'https://acme.edu',
      jwksUrl: 'https://acme.edu/.well-known/jwks.json',
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256', 'ES256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
    });
  });

  it('keeps a cache version above the safe integer range exact', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksCacheVersion: 9_007_199_254_740_993n,
      })?.jwksCacheVersion,
    ).toBe('9007199254740993');
  });

  it('keeps a normalized raw bigint version exact', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksCacheVersion: '9007199254740993',
      })?.jwksCacheVersion,
    ).toBe('9007199254740993');
  });

  it('keeps an inline key set and a disabled status', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksUrl: null,
        publicKeysJwks: {
          keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
        },
        status: 'disabled',
      }),
    ).toMatchObject({
      jwksUrl: null,
      publicKeysJwks: {
        keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
      },
      status: 'disabled',
    });
  });

  it('keeps an inline key set at the 16-key ceiling', () => {
    const keys = Array.from({ length: 16 }, (_unused, index) => ({
      kty: 'RSA',
      n: TEST_RSA_2048_MODULUS,
      e: 'AQAB',
      kid: `key-${index}`,
    }));

    expect(
      identityConfigFromRow({
        ...row,
        jwksUrl: null,
        publicKeysJwks: { keys },
      })?.publicKeysJwks,
    ).toEqual({ keys });
  });

  it.each([
    ['an algorithm outside the allowlist', { allowedAlgorithms: ['HS256'] }],
    ['a duplicated algorithm', { allowedAlgorithms: ['RS256', 'RS256'] }],
    ['an empty algorithm list', { allowedAlgorithms: [] }],
    ['a non-HTTPS key URL', { jwksUrl: 'http://acme.edu/jwks.json' }],
    [
      'a key URL on a non-443 port',
      { jwksUrl: 'https://acme.edu:8443/jwks.json' },
    ],
    [
      'an inline JWKS above the key ceiling',
      {
        jwksUrl: null,
        publicKeysJwks: {
          keys: Array.from({ length: 17 }, (_, index) => ({
            kty: 'RSA',
            n: TEST_RSA_2048_MODULUS,
            e: 'AQAB',
            kid: `key-${index}`,
          })),
        },
      },
    ],
    [
      'neither a key URL nor an inline key set',
      { jwksUrl: null, publicKeysJwks: null },
    ],
    ['a TTL outside its bounds', { maxAssertionTtlSeconds: 3_601 }],
    ['a status outside its vocabulary', { status: 'pending' }],
    ['a cache version that is not a positive bigint', { jwksCacheVersion: 0n }],
  ])('refuses %s', (_reason, override) => {
    expect(identityConfigFromRow({ ...row, ...override })).toBeUndefined();
  });

  it('refuses stored private JWK members rather than returning part of them', () => {
    expect(
      identityConfigFromRow({
        ...row,
        publicKeysJwks: {
          keys: [
            {
              kty: 'RSA',
              n: TEST_RSA_2048_MODULUS,
              e: 'AQAB',
              d: 'private-material',
            },
          ],
        },
      }),
    ).toBeUndefined();
  });
});

describe('storedIdentityConfigFromRow', () => {
  it('adds the update time a stored configuration carries', () => {
    expect(storedIdentityConfigFromRow({ ...row, status: 'disabled' })).toEqual(
      {
        organizationId: 'org_acme',
        jwksCacheVersion: '1',
        issuer: 'https://acme.edu',
        jwksUrl: 'https://acme.edu/.well-known/jwks.json',
        publicKeysJwks: null,
        allowedAlgorithms: ['RS256', 'ES256'],
        maxAssertionTtlSeconds: 300,
        status: 'disabled',
        updatedAt: new Date('2026-09-22T12:34:56.000Z'),
        revision: '7',
      },
    );
  });

  it('keeps a revision above the safe integer range exact', () => {
    expect(
      storedIdentityConfigFromRow({ ...row, revision: 9007199254740993n })
        ?.revision,
    ).toBe('9007199254740993');
  });

  it.each([undefined, null, 0n, -1n, 'x', 1.5])(
    'refuses a row whose revision is %p',
    (revision) => {
      expect(storedIdentityConfigFromRow({ ...row, revision })).toBeUndefined();
    },
  );

  it('refuses a row with no usable update time', () => {
    expect(
      storedIdentityConfigFromRow({ ...row, updatedAt: 'yesterday' }),
    ).toBeUndefined();
  });
});

const NOW = new Date('2026-09-22T12:34:56.000Z');
const OWNER_CONTEXT = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: NOW,
  deadlineMs: 5_000,
  userId: 'usr_owner',
  organizationId: 'org_acme',
  scopes: [],
});

function ownerSaveInput() {
  return {
    context: OWNER_CONTEXT,
    userId: 'usr_owner',
    organizationId: 'org_acme',
    issuer: 'https://acme.edu',
    jwksUrl: 'https://acme.edu/.well-known/jwks.json',
    publicKeysJwks: null,
    allowedAlgorithms: ['RS256', 'ES256'] as const,
    maxAssertionTtlSeconds: 300,
    sourceKind: 'url' as const,
    keyThumbprints: [],
  };
}

function operatorDisableInput() {
  return {
    requestId: 'req_01J00000000000000000000000',
    occurredAt: NOW,
    actorUsername: 'operator_alice',
    organizationId: 'org_acme',
  };
}

type OperatorConfigClient = ConstructorParameters<
  typeof PostgresOperatorOrganizationIdentityConfigRepository
>[0];

describe('Organization identity configuration Security journal', () => {
  it('writes organization.identity_config_set with the stored public configuration', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [{ ...row }],
    ];

    await expect(
      new PostgresOrganizationIdentityConfigRepository(
        prisma.client(),
      ).saveForOwner(ownerSaveInput()),
    ).resolves.toMatchObject({ kind: 'saved' });

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'organization.identity_config_set',
        organizationId: 'org_acme',
        userAccountId: null,
        state: {
          issuer: 'https://acme.edu',
          jwksUrl: 'https://acme.edu/.well-known/jwks.json',
          publicKeysJwks: null,
          allowedAlgorithms: ['RS256', 'ES256'],
          maxAssertionTtlSeconds: 300,
          status: 'active',
          revision: '7',
          jwksCacheVersion: '1',
        },
      }),
    ]);
  });

  it('saves and journals an issuer of 2,048 bytes', async () => {
    const issuer = `https://acme.edu/${'a'.repeat(2_048 - 'https://acme.edu/'.length)}`;
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [{ ...row, issuer }],
    ];

    await expect(
      new PostgresOrganizationIdentityConfigRepository(
        prisma.client(),
      ).saveForOwner({ ...ownerSaveInput(), issuer }),
    ).resolves.toMatchObject({ kind: 'saved' });

    const journal = securityJournalWrites(prisma)[0];
    expect(journal?.act).toBe('organization.identity_config_set');
    expect((journal?.state as { issuer?: string } | undefined)?.issuer).toBe(
      issuer,
    );
  });

  it('saves and journals an issuer containing a space', async () => {
    const issuer = 'https://acme.example/issuer with space';
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [{ ...row, issuer }],
    ];

    await expect(
      new PostgresOrganizationIdentityConfigRepository(
        prisma.client(),
      ).saveForOwner({
        ...ownerSaveInput(),
        issuer,
      }),
    ).resolves.toMatchObject({ kind: 'saved' });
    expect(securityJournalWrites(prisma)[0]?.state).toMatchObject({ issuer });
  });

  it.each<[string, string]>([
    ['an issuer containing a space', 'https://acme.example/issuer with space'],
    [
      'an issuer of 2,048 bytes',
      `https://acme.edu/${'a'.repeat(2_048 - 'https://acme.edu/'.length)}`,
    ],
  ])('disables and journals %s', async (_description, issuer) => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'usr_operator' }],
      [{ id: 'org_acme' }],
      [{ ...row, issuer }],
      [{ ...row, issuer, status: 'disabled' }],
    ];

    await expect(
      new PostgresOperatorOrganizationIdentityConfigRepository(
        prisma.client() as unknown as OperatorConfigClient,
      ).disableForOperator(operatorDisableInput()),
    ).resolves.toMatchObject({ kind: 'disabled' });
    expect(securityJournalWrites(prisma)[0]?.state).toMatchObject({
      issuer,
      status: 'disabled',
    });
  });

  it('projects inline public keys to the allowed members in the journal state', async () => {
    const publicKey = {
      kty: 'RSA',
      n: TEST_RSA_2048_MODULUS,
      e: 'AQAB',
      kid: 'key-1',
      contact: 'ops@example.test',
    };
    const stored = {
      ...row,
      jwksUrl: null,
      publicKeysJwks: { keys: [publicKey] },
    };
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [{ ...stored }],
    ];

    const result = await new PostgresOrganizationIdentityConfigRepository(
      prisma.client(),
    ).saveForOwner({
      ...ownerSaveInput(),
      jwksUrl: null,
      publicKeysJwks: { keys: [publicKey] },
    });

    expect(result.kind).toBe('saved');
    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.state).toMatchObject({
      publicKeysJwks: {
        keys: [
          { kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB', kid: 'key-1' },
        ],
      },
    });
    const entry = writes[0];
    if (entry === undefined) {
      throw new Error('identity configuration journal entry is missing');
    }
    const keys = (
      entry.state as { publicKeysJwks: { keys: Record<string, unknown>[] } }
    ).publicKeysJwks.keys;
    expect(keys[0]).not.toHaveProperty('contact');
    if (result.kind !== 'saved') {
      throw new Error('identity configuration save did not succeed');
    }
    expect(result.config.publicKeysJwks?.keys[0]).toMatchObject({
      contact: 'ops@example.test',
    });
  });

  it('writes nothing when the owner saves an unchanged configuration', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [],
      [{ ...row }],
    ];

    await expect(
      new PostgresOrganizationIdentityConfigRepository(
        prisma.client(),
      ).saveForOwner(ownerSaveInput()),
    ).resolves.toMatchObject({ kind: 'unchanged' });
    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('writes organization.identity_config_set when the operator disables the configuration', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'usr_operator' }],
      [{ id: 'org_acme' }],
      [{ ...row }],
      [{ ...row, status: 'disabled' }],
    ];

    await expect(
      new PostgresOperatorOrganizationIdentityConfigRepository(
        prisma.client() as unknown as OperatorConfigClient,
      ).disableForOperator(operatorDisableInput()),
    ).resolves.toMatchObject({ kind: 'disabled' });

    const writes = securityJournalWrites(prisma);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      act: 'organization.identity_config_set',
      organizationId: 'org_acme',
      userAccountId: null,
    });
    expect(writes[0]?.state).toMatchObject({
      status: 'disabled',
      revision: '7',
      jwksCacheVersion: '1',
    });
  });

  it('fails an identity configuration save when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ status: 'active' }],
      [{ role: 'owner', status: 'active' }],
      [{ ...row }],
    ];

    await expect(
      new PostgresOrganizationIdentityConfigRepository(
        withFailingSecurityJournal(prisma),
      ).saveForOwner(ownerSaveInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fails an operator disable when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      undefined,
      [{ id: 'usr_operator' }],
      [{ id: 'org_acme' }],
      [{ ...row }],
      [{ ...row, status: 'disabled' }],
    ];

    await expect(
      new PostgresOperatorOrganizationIdentityConfigRepository(
        withFailingSecurityJournal(prisma) as unknown as OperatorConfigClient,
      ).disableForOperator(operatorDisableInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
