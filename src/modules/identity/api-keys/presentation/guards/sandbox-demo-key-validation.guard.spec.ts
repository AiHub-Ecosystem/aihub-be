import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { ExecutionContext } from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';

import type {
  ApiKeyAuthenticatorPort,
  AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { SandboxDemoKeyValidationGuard } from './sandbox-demo-key-validation.guard';

const CONFIG = {
  NODE_ENV: 'test',
  AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
  AIHUB_PRODUCTION_HOST: 'api.aihub.test',
  AIHUB_STAGING_HOST: undefined,
  AIHUB_DEVELOPMENT_HOST: undefined,
  AIHUB_SANDBOX_HOST: 'sandbox.aihub.test',
  AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
} satisfies RequestEnvironmentConfig;

const AUTHENTICATED = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_01',
  environment: 'sandbox',
  scopes: ['writing.grade'],
  rateLimitRpm: 600,
  sandboxRateLimitRpm: 5,
  maxConcurrent: 3,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['sandbox'],
} satisfies AuthenticatedApiKey;

type TestRequest = {
  headers: Record<string, string>;
  ip: string;
  aihubAuth?: AuthenticatedApiKey;
};

class RecordingAuthenticator implements ApiKeyAuthenticatorPort {
  readonly credentials: {
    value: string;
    clientIp: string;
    forceFresh?: boolean;
  }[] = [];

  async authenticate(input: {
    value: string;
    environment: AihubEnvironment;
    clientIp: string;
    forceFresh?: boolean;
  }): Promise<typeof AUTHENTICATED> {
    this.credentials.push(input);
    return AUTHENTICATED;
  }

  async authenticateByHash(): Promise<typeof AUTHENTICATED> {
    throw new Error('authenticateByHash is not used in this spec');
  }
}

function request(headers: Record<string, string>): TestRequest {
  return {
    headers: {
      host: 'sandbox.aihub.test',
      'x-aihub-visitor-ip': '203.0.113.25',
      ...headers,
    },
    ip: '172.16.7.9',
  };
}

function context(value: unknown): ExecutionContext {
  return new ExecutionContextHost([value]);
}

function guard(
  authenticator: RecordingAuthenticator,
): SandboxDemoKeyValidationGuard {
  return new SandboxDemoKeyValidationGuard(authenticator, CONFIG);
}

describe('SandboxDemoKeyValidationGuard', () => {
  it('scopes abuse protection to the visitor IP supplied by the authenticated BFF', async () => {
    const authenticator = new RecordingAuthenticator();

    await guard(authenticator).canActivate(
      context(
        request({
          'x-api-key': `aihub_sandbox_${'A'.repeat(43)}`,
        }),
      ),
    );
    await guard(authenticator).canActivate(
      context(
        request({
          'x-api-key': `aihub_sandbox_${'B'.repeat(43)}`,
        }),
      ),
    );

    expect(authenticator.credentials[0]?.clientIp).toBe('203.0.113.25');
    expect(authenticator.credentials[0]?.forceFresh).toBe(true);
  });

  it('fails closed when the BFF omits a valid visitor IP', async () => {
    const authenticator = new RecordingAuthenticator();

    await expect(
      guard(authenticator).canActivate(
        context(request({ 'x-aihub-visitor-ip': 'forged' })),
      ),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
    expect(authenticator.credentials).toEqual([]);
  });

  it('keeps the Organization allowance and Sandbox key cap separate', async () => {
    const authenticator = new RecordingAuthenticator();
    const value = request({ 'x-api-key': `aihub_sandbox_${'A'.repeat(43)}` });

    await guard(authenticator).canActivate(context(value));

    expect(value.aihubAuth).toMatchObject({
      apiKeyId: 'ak_01',
      rateLimitRpm: 600,
      sandboxRateLimitRpm: 5,
    });
  });
});
