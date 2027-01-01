import type { Provider } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import { appConfig } from '@/config/runtime-configuration';
import {
  ADMISSION_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  type PostgresRawRow,
  type PrismaClient,
} from '@/modules/persistence/persistence.module';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';

import {
  API_KEY_REPOSITORY,
  type ApiKeyRepositoryPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  ORGANIZATION_AUDIT_EVENT_READ,
  type OrganizationAuditEventReadPort,
} from '@/modules/identity/audit/application/organization-audit-event-read.port';
import { IdentityModule } from '@/modules/identity/identity.module';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfigRepositoryPort,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';

function isProvider(value: unknown): value is Provider {
  if (typeof value === 'function') {
    return true;
  }
  if (value === null || typeof value !== 'object' || !('provide' in value)) {
    return false;
  }
  return (
    'useValue' in value ||
    'useClass' in value ||
    'useFactory' in value ||
    'useExisting' in value
  );
}

const providerMetadata: unknown = Reflect.getMetadata(
  'providers',
  IdentityModule,
);
if (!Array.isArray(providerMetadata)) {
  throw new Error('Identity providers metadata is not an array');
}
const providers: Provider[] = providerMetadata.filter(isProvider);

function providerForDescription(description: string): Provider {
  const provider = providers.find(
    (candidate) =>
      'provide' in candidate &&
      typeof candidate.provide === 'symbol' &&
      candidate.provide.description === description,
  );
  if (provider === undefined) {
    throw new Error(`Identity provider not found: ${description}`);
  }
  return provider;
}

function providerForToken(token: unknown): Provider {
  const provider = providers.find(
    (candidate) => 'provide' in candidate && candidate.provide === token,
  );
  if (provider === undefined) {
    throw new Error('Identity provider not found for token');
  }
  return provider;
}

function symbolToken(provider: Provider): symbol {
  if (!('provide' in provider) || typeof provider.provide !== 'symbol') {
    throw new Error('Identity provider token is not a symbol');
  }
  return provider.provide;
}

function createClient(
  apiKeyRow: PostgresRawRow,
  identityConfigRow: PostgresRawRow,
) {
  const prisma = new ScriptedPrisma();
  prisma.outside = [[apiKeyRow], [identityConfigRow], []];
  return {
    client: prisma.client(),
    prisma,
  };
}

async function createReadModule(clients: {
  readonly writer: PrismaClient;
  readonly replica: PrismaClient;
  readonly admission: PrismaClient;
  readonly scope: 'production' | 'sandbox';
}): Promise<TestingModule> {
  const transactionToken = symbolToken(
    providerForDescription('IDENTITY_TRANSACTION_CLIENT'),
  );
  return Test.createTestingModule({
    providers: [
      { provide: transactionToken, useValue: clients.writer },
      {
        provide: appConfig.KEY,
        useValue: { AIHUB_RUNTIME_DATABASE_SCOPE: clients.scope },
      },
      {
        provide: CONTROL_PLANE_READ_PRISMA_CLIENT,
        useValue: { prisma: clients.replica },
      },
      {
        provide: ADMISSION_PRISMA_CLIENT,
        useValue: { prisma: clients.admission },
      },
      providerForDescription('IDENTITY_READ_CLIENT'),
      providerForDescription('IDENTITY_ADMISSION_CLIENT'),
      providerForToken(API_KEY_REPOSITORY),
      providerForToken(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY),
      providerForToken(ORGANIZATION_AUDIT_EVENT_READ),
    ],
  }).compile();
}

describe('IdentityModule database read wiring', () => {
  it.each(['production', 'sandbox'] as const)(
    'keeps %s admission reads separate from owner, audit and last-used work',
    async (scope) => {
      const writer = new ScriptedPrisma();
      const replica = new ScriptedPrisma();
      const admission = new ScriptedPrisma();
      admission.outside = [[]];
      admission.inside = [undefined, null];
      const module = await createReadModule({
        writer: writer.client(),
        replica: replica.client(),
        admission: admission.client(),
        scope,
      });
      const apiKeys = module.get<ApiKeyRepositoryPort>(API_KEY_REPOSITORY);
      const configs = module.get<OrganizationIdentityConfigRepositoryPort>(
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
      );
      const unavailable = Object.assign(new Error('capacity unavailable'), {
        code: 'P1001',
      });
      writer.statementFailure = unavailable;
      replica.statementFailure = unavailable;

      await expect(apiKeys.findByHash('a'.repeat(64))).resolves.toBeNull();
      await expect(
        configs.findActiveByOrganizationId('org_acme'),
      ).resolves.toBeNull();

      writer.statementFailure = undefined;
      replica.statementFailure = undefined;
      admission.statementFailure = unavailable;
      const general = scope === 'sandbox' ? replica : writer;
      general.inside = [undefined, null];
      await expect(
        configs.findByOrganizationId('org_acme'),
      ).resolves.toBeNull();
      await expect(
        apiKeys.touchLastUsed(
          'org_acme',
          'ak_backend',
          new Date('2026-09-22T00:00:00.000Z'),
        ),
      ).resolves.toBeUndefined();
      const audit = module.get<OrganizationAuditEventReadPort>(
        ORGANIZATION_AUDIT_EVENT_READ,
      );
      general.inside = [undefined, []];
      await expect(
        audit.listAuditEvents({
          context: createRequestContext({
            requestId: 'req_01J00000000000000000000000',
            receivedAt: new Date('2026-09-22T00:00:00.000Z'),
            deadlineMs: 5_000,
            organizationId: 'org_acme',
            userId: 'usr_01J00000000000000000000000',
            scopes: [],
          }),
          organizationId: 'org_acme',
          filter: {},
          limit: 10,
        }),
      ).resolves.toEqual([]);
      await module.close();
    },
  );

  it('uses the writer for durable reads and does not fall back to a replica', async () => {
    const currentApiKey = {
      organizationId: 'org_acme',
      apiKeyId: 'ak_backend',
      organizationStatus: 'active',
      status: 'active',
      scopes: ['writing.grade'],
      entitlements: ['writing'],
      allowedEnvironments: ['production'],
      expiresAt: null,
      rateLimitRpm: 600,
      maxConcurrent: 20,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
    };
    const currentIdentityConfig = {
      organizationId: 'org_acme',
      issuer: 'https://acme.edu',
      jwksUrl: 'https://acme.edu/.well-known/jwks.json',
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
      jwksCacheVersion: 2n,
    };
    const staleApiKey = { ...currentApiKey, status: 'revoked' };
    const staleIdentityConfig = {
      ...currentIdentityConfig,
      issuer: 'https://stale.acme.edu',
      jwksCacheVersion: 1n,
    };
    const writer = createClient(currentApiKey, currentIdentityConfig);
    const replica = createClient(staleApiKey, staleIdentityConfig);
    const module = await createReadModule({
      writer: writer.client,
      replica: replica.client,
      admission: writer.client,
      scope: 'production',
    });

    const apiKeys = module.get<ApiKeyRepositoryPort>(API_KEY_REPOSITORY);
    await expect(apiKeys.findByHash('a'.repeat(64))).resolves.toMatchObject({
      status: 'active',
    });
    expect(
      writer.prisma.statements.filter(({ name }) =>
        name.includes('FROM api_keys'),
      ),
    ).toHaveLength(1);
    expect(replica.prisma.statements).toHaveLength(0);

    await apiKeys.touchLastUsed(
      'org_acme',
      'ak_backend',
      new Date('2026-09-22T00:00:00.000Z'),
    );
    expect(writer.prisma.opened).toBe(1);
    expect(replica.prisma.opened).toBe(0);

    const configs = module.get<OrganizationIdentityConfigRepositoryPort>(
      ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
    );
    writer.prisma.inside = [
      [{ set_config: 'org_acme' }],
      currentIdentityConfig,
    ];
    await expect(
      configs.findActiveByOrganizationId('org_acme'),
    ).resolves.toMatchObject({
      issuer: 'https://acme.edu',
      jwksCacheVersion: '2',
    });
    expect(
      writer.prisma.statements.some(
        ({ name }) => name === 'organizationIdentityConfig.findFirst',
      ),
    ).toBe(true);
    expect(replica.prisma.statements).toHaveLength(0);

    const audit = module.get<OrganizationAuditEventReadPort>(
      ORGANIZATION_AUDIT_EVENT_READ,
    );
    await expect(
      audit.listAuditEvents({
        context: createRequestContext({
          requestId: 'req_01J00000000000000000000000',
          receivedAt: new Date('2026-09-22T00:00:00.000Z'),
          deadlineMs: 5_000,
          organizationId: 'org_acme',
          userId: 'usr_01J00000000000000000000000',
          scopes: [],
        }),
        organizationId: 'org_acme',
        filter: {},
        limit: 10,
      }),
    ).resolves.toEqual([]);
    expect(writer.prisma.opened).toBeGreaterThanOrEqual(2);
    expect(replica.prisma.opened).toBe(0);

    writer.prisma.statementFailure = Object.assign(
      new Error('writer unreachable'),
      { code: 'P1001' },
    );
    await expect(apiKeys.findByHash('b'.repeat(64))).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(replica.prisma.statements).toHaveLength(0);

    await module.close();
  });
});
