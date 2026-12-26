import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { getMetrics } from '@/common/observability/metrics/metrics';
import type {
  ApiKeyAuthenticatorPort,
  AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { REQUIRED_API_KEY_SCOPE_METADATA } from '@/modules/identity/shared/presentation/access-control/require-api-key-scope.decorator';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import type {
  ResolvedUserIdentity,
  UserIdentityInput,
  UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import type { EndUserErasureFencePort } from '@/modules/privacy/application/end-user-erasure-fence.port';

import { ApiKeyUserIdentityGuard } from './api-key-user-identity.guard';

const authenticated: AuthenticatedApiKey = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  environment: 'production',
  scopes: ['speaking.grade'],
  rateLimitRpm: 60,
  maxConcurrent: 3,
  monthlyRequestQuota: 500,
  hardStopOnQuota: true,
  allowedEnvironments: ['production'],
};

const resolved: ResolvedUserIdentity = {
  userId: 'student-123',
  organizationId: 'org_acme',
  scopes: [],
  mode: 'declared_id',
};

async function rejectedAuthCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="auth"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

function request(headers: Record<string, unknown> = {}) {
  return {
    headers: {
      host: 'api.acme-real-domain.com',
      'x-api-key': 'aihub_sk_value',
      'x-user-identity': 'student-123',
      ...headers,
    },
    hostname: 'api.acme-real-domain.com',
    ip: '203.0.113.7',
  };
}

function context(
  value: Record<string, unknown>,
  handler: () => void = () => undefined,
): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => value }),
    getHandler: () => handler,
    getClass: () => Object,
  } as unknown as ExecutionContext;
}

function guard(
  options: {
    readonly authenticator?: Pick<ApiKeyAuthenticatorPort, 'authenticate'>;
    readonly resolver?: UserIdentityResolverPort;
    readonly fence?: EndUserErasureFencePort;
  } = {},
) {
  return new ApiKeyUserIdentityGuard(
    new Reflector(),
    {
      authenticate:
        options.authenticator?.authenticate ?? (async () => authenticated),
      authenticateByHash: async () => {
        throw new Error('authenticateByHash is not used in this spec');
      },
    },
    options.resolver ?? { resolve: async () => resolved },
    {
      NODE_ENV: 'test',
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      AIHUB_PRODUCTION_HOST: 'api.acme-real-domain.com',
      AIHUB_STAGING_HOST: undefined,
      AIHUB_DEVELOPMENT_HOST: undefined,
      AIHUB_SANDBOX_HOST: undefined,
    } satisfies RequestEnvironmentConfig,
    options.fence ?? { isFenced: async () => false },
  );
}

describe('ApiKeyUserIdentityGuard', () => {
  it('refuses a missing required scope before resolving user identity', async () => {
    const handler = () => undefined;
    Reflect.defineMetadata(
      REQUIRED_API_KEY_SCOPE_METADATA,
      'speaking.grade',
      handler,
    );
    let forceFresh: boolean | undefined;
    const value = request();

    await expect(
      guard({
        authenticator: {
          authenticate: async (credentials) => {
            forceFresh = credentials.forceFresh;
            return { ...authenticated, scopes: ['writing.grade'] };
          },
        },
        resolver: {
          resolve: async () => {
            throw new Error('scope must be checked before identity resolution');
          },
        },
      }).canActivate(context(value, handler)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(forceFresh).toBe(true);
    expect(value).not.toHaveProperty('aihubIdentity');
  });

  it('attaches the resolved End-User ID to the authenticated request', async () => {
    const value = request();

    await expect(guard().canActivate(context(value))).resolves.toBe(true);
    expect(value).toMatchObject({
      aihubAuth: authenticated,
      aihubIdentity: resolved,
    });
  });

  it('resolves the identity against the authenticated Organization', async () => {
    const inputs: UserIdentityInput[] = [];
    const value = request();

    await guard({
      resolver: {
        resolve: async (input) => {
          inputs.push(input);
          return resolved;
        },
      },
    }).canActivate(context(value));

    expect(inputs).toEqual([
      {
        value: 'student-123',
        organizationId: 'org_acme',
        apiKeyId: 'ak_backend',
        failureBudgetLimit: 60,
      },
    ]);
  });

  it('refuses a fenced subject and lets another End-User ID through', async () => {
    const fenced = request();
    await expect(
      guard({
        fence: {
          isFenced: async (subject) => subject.endUserId === 'student-123',
        },
      }).canActivate(context(fenced)),
    ).rejects.toMatchObject({
      code: 'END_USER_ERASURE_IN_PROGRESS',
      httpStatus: 409,
      retryable: false,
    });
    expect(fenced).not.toHaveProperty('meteringEvidence');

    const other = request({ 'x-user-identity': 'student-456' });
    await expect(
      guard({
        resolver: {
          resolve: async () => ({ ...resolved, userId: 'student-456' }),
        },
        fence: {
          isFenced: async (subject) => subject.endUserId === 'student-123',
        },
      }).canActivate(context(other)),
    ).resolves.toBe(true);
  });

  it('fails closed when the fence read fails', async () => {
    await expect(
      guard({
        fence: {
          isFenced: async () => {
            throw new Error('connection refused');
          },
        },
      }).canActivate(context(request())),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
    });
  });

  it('refuses a request with no X-User-Identity header', async () => {
    const before = await rejectedAuthCount();
    await expect(
      guard().canActivate(context(request({ 'x-user-identity': undefined }))),
    ).rejects.toMatchObject({ code: 'USER_IDENTITY_REQUIRED' });
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('refuses an X-User-Identity that is not a usable string', async () => {
    await expect(
      guard().canActivate(context(request({ 'x-user-identity': '   ' }))),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });

    await expect(
      guard().canActivate(
        context(request({ 'x-user-identity': ['student-123'] })),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
  });

  // The resolver trusts its caller to pass the right Organization. A signed
  // assertion minted for another tenant would otherwise resolve successfully
  // and let one Organization record another tenant's End-User ID.
  it('refuses an identity that resolves to another Organization', async () => {
    const before = await rejectedAuthCount();
    const value = request();

    await expect(
      guard({
        resolver: {
          resolve: async () => ({
            ...resolved,
            organizationId: 'org_other',
          }),
        },
      }).canActivate(context(value)),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(value).not.toHaveProperty('aihubIdentity');
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('lets an authentication failure surface unchanged', async () => {
    await expect(
      guard({
        authenticator: {
          authenticate: async () => {
            throw Object.assign(new Error('nope'), { code: 'UNAUTHORIZED' });
          },
        },
      }).canActivate(context(request())),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('lets an identity-provider outage surface as retryable', async () => {
    const before = await rejectedAuthCount();
    await expect(
      guard({
        resolver: {
          resolve: async () => {
            throw Object.assign(new Error('jwks'), {
              code: 'IDENTITY_PROVIDER_UNAVAILABLE',
              retryable: true,
            });
          },
        },
      }).canActivate(context(request())),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
    expect(await rejectedAuthCount()).toBe(before);
  });
});
