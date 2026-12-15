import type { ExecutionContext } from '@nestjs/common';

import { getMetrics } from '@/common/observability/metrics/metrics';
import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { UserIdentityResolverPort } from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import type { EndUserErasureFencePort } from '@/modules/privacy/application/end-user-erasure-fence.port';
import {
  LOCAL_DEVELOPMENT_ORGANIZATION_ID,
  type RequestEnvironmentConfig,
} from './request-environment';
import { UserIdentityGuard } from './user-identity.guard';

const authenticated: AuthenticatedApiKey = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  environment: 'production',
  scopes: ['writing.grade'],
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['production'],
};

async function rejectedAuthCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="auth"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

function context(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;
}

function guard(
  operation: string,
  resolver: UserIdentityResolverPort = {
    resolve: async () => ({
      userId: 'user_123',
      organizationId: 'org_acme',
      scopes: [],
      mode: 'declared_id',
    }),
  },
  configuration: RequestEnvironmentConfig = {
    NODE_ENV: 'production',
    AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
    AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    AIHUB_PRODUCTION_HOST: undefined,
    AIHUB_STAGING_HOST: undefined,
    AIHUB_DEVELOPMENT_HOST: undefined,
    AIHUB_SANDBOX_HOST: undefined,
  },
  fence: EndUserErasureFencePort = { isFenced: async () => false },
) {
  return new UserIdentityGuard(
    { getAllAndOverride: () => operation } as never,
    resolver,
    configuration,
    fence,
  );
}

describe('UserIdentityGuard', () => {
  it('rejects a missing user identity for user-scoped operations', async () => {
    const before = await rejectedAuthCount();
    const request: Record<string, unknown> = {
      headers: {},
      aihubAuth: authenticated,
    };

    await expect(
      guard('writing.task1.grade').canActivate(context(request)),
    ).rejects.toMatchObject({
      code: 'USER_IDENTITY_REQUIRED',
      httpStatus: 401,
    });
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('uses the synthetic actor only for the local development bypass', async () => {
    const request: Record<string, unknown> = {
      headers: {},
      aihubAuth: {
        ...authenticated,
        organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
      },
    };

    await expect(
      guard('writing.task1.grade', undefined, {
        NODE_ENV: 'test',
        AIHUB_ALLOW_UNAUTHENTICATED_DEV: true,
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        AIHUB_PRODUCTION_HOST: undefined,
        AIHUB_STAGING_HOST: undefined,
        AIHUB_DEVELOPMENT_HOST: undefined,
        AIHUB_SANDBOX_HOST: undefined,
      }).canActivate(context(request)),
    ).resolves.toBe(true);
    expect(request['aihubIdentity']).toEqual({
      userId: 'local-development',
      organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
      scopes: [],
      mode: 'declared_id',
    });
  });

  it('rejects a blank user identity instead of treating it as missing', async () => {
    const before = await rejectedAuthCount();
    const request: Record<string, unknown> = {
      headers: { 'x-user-identity': '   ' },
      aihubAuth: authenticated,
    };

    await expect(
      guard('writing.task1.grade').canActivate(context(request)),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY', httpStatus: 401 });
    expect(request['aihubIdentity']).toBeUndefined();
    expect(await rejectedAuthCount()).toBe(before);
  });

  it('refuses a fenced subject before attaching metering evidence', async () => {
    const request: Record<string, unknown> = {
      headers: { 'x-user-identity': 'user_123' },
      aihubAuth: authenticated,
    };

    await expect(
      guard('writing.task1.grade', undefined, undefined, {
        isFenced: async (subject) => subject.endUserId === 'user_123',
      }).canActivate(context(request)),
    ).rejects.toMatchObject({
      code: 'END_USER_ERASURE_IN_PROGRESS',
      httpStatus: 409,
      retryable: false,
    });
    expect(request['meteringEvidence']).toBeUndefined();
  });

  it('lets another End-User ID through while one is fenced', async () => {
    const request: Record<string, unknown> = {
      headers: { 'x-user-identity': 'user_123' },
      aihubAuth: authenticated,
    };
    const fence = {
      isFenced: async (subject: { endUserId: string }) =>
        subject.endUserId === 'someone_else',
    };

    await expect(
      guard('writing.task1.grade', undefined, undefined, fence).canActivate(
        context(request),
      ),
    ).resolves.toBe(true);
  });

  it('fails closed when the fence read fails', async () => {
    const request: Record<string, unknown> = {
      headers: { 'x-user-identity': 'user_123' },
      aihubAuth: authenticated,
    };

    await expect(
      guard('writing.task1.grade', undefined, undefined, {
        isFenced: async () => {
          throw new Error('connection refused');
        },
      }).canActivate(context(request)),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
    });
  });
});
