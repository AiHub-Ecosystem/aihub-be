import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { ReadOrganizationIdentityConfigResponseSchema } from '@/contracts/organization/identity-config';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { LimiterFake } from '@/modules/auth/testing/local-auth.controller.spec-support';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfigRepositoryPort,
  type SaveOrganizationIdentityConfigInput,
  type StoredOrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';
import { JWKS_CACHE } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { JWKS_KEY_PROVIDER } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';

export const USER_ID = 'usr_01J00000000000000000000000';
export const ORGANIZATION_ID = 'org_acme';
export const REQUEST_ID = 'req_01J00000000000000000000000';
export const IDENTITY_CONFIG_URL = `/v1/organizations/${ORGANIZATION_ID}/identity-config`;

export function identityConfigBody(response: { json(): unknown }) {
  return Value.Parse(
    ReadOrganizationIdentityConfigResponseSchema,
    response.json(),
  );
}

export {
  expectError,
  expectErrorCode,
} from './organization-invitation.controller.spec-support';

export function config(
  overrides: Partial<StoredOrganizationIdentityConfig> = {},
): StoredOrganizationIdentityConfig {
  return {
    organizationId: ORGANIZATION_ID,
    issuer: 'https://acme.edu',
    jwksUrl: 'https://acme.edu/.well-known/jwks.json',
    publicKeysJwks: {
      keys: [
        {
          kty: 'RSA',
          n: TEST_RSA_2048_MODULUS,
          e: 'AQAB',
          kid: 'rsa-1',
          alg: 'RS256',
        },
      ],
    },
    allowedAlgorithms: ['RS256', 'ES256'],
    maxAssertionTtlSeconds: 300,
    status: 'active',
    updatedAt: new Date('2026-09-22T12:34:56.000Z'),
    revision: '3',
    ...overrides,
  };
}

export class OrganizationIdentityConfigHarness {
  app!: NestFastifyApplication;
  configs!: jest.Mocked<OrganizationIdentityConfigRepositoryPort>;
  readonly admission = new OrganizationAdmissionHarness();
  now = 0;
  readonly limiter = new LimiterFake(() => this.now);
  result: StoredOrganizationIdentityConfig | null = config();
  auditWrites = 0;
  refusePrecondition = false;
  readonly purgeJwks = jest.fn(async (_organizationId: string) => undefined);
  readonly validateRemote = jest.fn(async (_url: string) => ({ keys: [] }));

  async init(): Promise<void> {
    this.configs = {
      findActiveByOrganizationId: jest.fn(
        async (_organizationId: string) => null,
      ),
      findByOrganizationId: jest.fn(
        async (_organizationId: string) => this.result,
      ),
      saveForOwner: jest.fn(
        async (input: SaveOrganizationIdentityConfigInput) => {
          if (this.refusePrecondition) {
            return { kind: 'precondition_failed' as const };
          }
          const next = config({
            issuer: input.issuer,
            jwksUrl: input.jwksUrl,
            publicKeysJwks: input.publicKeysJwks,
            allowedAlgorithms: input.allowedAlgorithms,
            maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
            status: this.result?.status ?? 'active',
            updatedAt: new Date('2026-09-24T12:34:56.000Z'),
            revision: '4',
          });
          const unchanged =
            this.result !== null &&
            this.result.issuer === next.issuer &&
            this.result.jwksUrl === next.jwksUrl &&
            JSON.stringify(this.result.publicKeysJwks) ===
              JSON.stringify(next.publicKeysJwks) &&
            JSON.stringify(this.result.allowedAlgorithms) ===
              JSON.stringify(next.allowedAlgorithms) &&
            this.result.maxAssertionTtlSeconds === next.maxAssertionTtlSeconds;
          if (!unchanged) {
            this.auditWrites += 1;
          }
          this.result = next;
          return {
            kind: unchanged ? ('unchanged' as const) : ('saved' as const),
            config: next,
          };
        },
      ),
    };

    const moduleBuilder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(this.limiter)
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue(this.configs)
      .overrideProvider(JWKS_KEY_PROVIDER)
      .useValue({
        resolve: async () => ({ keys: [] }),
        validateRemote: this.validateRemote,
      })
      .overrideProvider(JWKS_CACHE)
      .useValue({
        getJwks: async () => undefined,
        setJwks: async () => true,
        deleteJwks: this.purgeJwks,
        tryAcquireRefresh: async () => ({
          acquired: true,
          available: true,
          ownerToken: 'owner-1',
        }),
      });

    applyOrganizationAdmissionModuleOverrides(moduleBuilder, this.admission);
    const moduleRef = await moduleBuilder.compile();
    this.app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
    });
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.now += 15 * 60_000;
    this.result = config();
    this.admission.reset();
    this.auditWrites = 0;
    this.refusePrecondition = false;
    this.purgeJwks.mockReset().mockResolvedValue(undefined);
    this.validateRemote.mockReset().mockResolvedValue({ keys: [] });
    jest.clearAllMocks();
  }

  read(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = IDENTITY_CONFIG_URL,
  ) {
    return this.app.inject({ method: 'GET', url, headers });
  }

  set(
    payload: Record<string, unknown> | string,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = IDENTITY_CONFIG_URL,
  ) {
    return this.app.inject({
      method: 'PUT',
      url,
      headers:
        typeof payload === 'string'
          ? { ...headers, 'content-type': 'application/json' }
          : headers,
      payload,
    });
  }
}
