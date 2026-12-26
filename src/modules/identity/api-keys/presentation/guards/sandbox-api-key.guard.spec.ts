import type { ExecutionContext } from '@nestjs/common';

import type {
  ApiKeyAuthenticatorPort,
  AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import type { SandboxAssertionPolicyPort } from '@/modules/identity/user-assertions/application/sandbox/sandbox-assertion-policy.port';
import { SandboxApiKeyGuard } from './sandbox-api-key.guard';

const authenticated: AuthenticatedApiKey = {
  organizationId: 'org_sandbox',
  apiKeyId: 'ak_sandbox',
  environment: 'sandbox',
  scopes: ['speaking.grade'],
  rateLimitRpm: 60,
  sandboxRateLimitRpm: 5,
  maxConcurrent: 3,
  monthlyRequestQuota: 500,
  hardStopOnQuota: true,
  allowedEnvironments: ['sandbox'],
};

function request(overrides: Record<string, unknown> = {}) {
  return {
    headers: { host: 'sandbox.aihub.test', 'x-api-key': 'aihub_sk_value' },
    hostname: 'sandbox.aihub.test',
    ip: '203.0.113.7',
    ...overrides,
  };
}

function context(value: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => value }),
  } as unknown as ExecutionContext;
}

function policy(
  overrides: Partial<SandboxAssertionPolicyPort> = {},
): SandboxAssertionPolicyPort {
  return {
    isEnabled: () => true,
    allows: (organizationId) => organizationId === 'org_sandbox',
    ...overrides,
  };
}

function guard(
  options: {
    readonly policy?: SandboxAssertionPolicyPort;
    readonly authenticator?: Pick<ApiKeyAuthenticatorPort, 'authenticate'>;
    readonly productionHost?: string;
  } = {},
) {
  return new SandboxApiKeyGuard(
    {
      authenticate:
        options.authenticator?.authenticate ?? (async () => authenticated),
      authenticateByHash: async () => {
        throw new Error('authenticateByHash is not used in this spec');
      },
    },
    options.policy ?? policy(),
    {
      NODE_ENV: 'test',
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
      AIHUB_PRODUCTION_HOST: options.productionHost,
      AIHUB_STAGING_HOST: undefined,
      AIHUB_DEVELOPMENT_HOST: undefined,
      AIHUB_SANDBOX_HOST: 'sandbox.aihub.test',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    } satisfies RequestEnvironmentConfig,
  );
}

describe('SandboxApiKeyGuard', () => {
  it('authenticates a sandbox key and exposes it on the request', async () => {
    const value = request();

    await expect(guard().canActivate(context(value))).resolves.toBe(true);
    expect(value).toMatchObject({
      aihubAuth: authenticated,
    });
  });

  // A deployment without a sandbox should look like a build that never had
  // the route, rather than advertising a feature it will not perform.
  it('answers NOT_FOUND when no sandbox is configured', async () => {
    await expect(
      guard({ policy: policy({ isEnabled: () => false }) }).canActivate(
        context(request()),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a valid key belonging to an organization outside the allowlist', async () => {
    const value = request();

    await expect(
      guard({
        authenticator: {
          authenticate: async () => ({
            ...authenticated,
            organizationId: 'org_acme',
          }),
        },
      }).canActivate(context(value)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The key authenticated; it is the allowlist that refused it. `ApiKeyGuard`
    // attaches before its own scope check for the same reason: the identity is
    // real and the error handler may want it.
    expect(value).toMatchObject({
      aihubAuth: { organizationId: 'org_acme' },
    });
  });

  it('refuses when the allowlist names an organization but no key is configured', async () => {
    await expect(
      guard({
        policy: policy({ isEnabled: () => false, allows: () => true }),
      }).canActivate(context(request())),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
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

  it('refuses a host that is not bound to an environment', async () => {
    await expect(
      guard().canActivate(
        context(
          request({
            hostname: 'evil.example.com',
            headers: {
              host: 'evil.example.com',
              'x-api-key': 'aihub_sk_value',
            },
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_ALLOWED' });
  });

  it('rejects the configured Production host before API-key authentication', async () => {
    const authenticate = jest.fn(async () => authenticated);
    const value = request({
      hostname: 'api.aihub.test',
      headers: {
        host: 'api.aihub.test',
        'x-api-key': 'aihub_sk_value',
      },
    });

    await expect(
      guard({
        productionHost: 'api.aihub.test',
        authenticator: { authenticate },
      }).canActivate(context(value)),
    ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_ALLOWED' });
    expect(authenticate).not.toHaveBeenCalled();
  });
});
