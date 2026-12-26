import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Type } from '@sinclair/typebox';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  type DispatchResult,
  OPERATION_DISPATCHER,
  type OperationDispatcherPort,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecution,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  JWKS_KEY_PROVIDER,
  type JwksKeyProviderPort,
} from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import {
  USER_ASSERTION_FAILURE_BUDGET,
  type UserAssertionFailureBudgetDecision,
  type UserAssertionFailureBudgetPort,
  type UserAssertionFailureBudgetRequest,
} from '@/modules/identity/user-assertions/application/user-assertion-failure-budget.port';
import { USER_ASSERTION_REPLAY_MARKER } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import { bootTestHttpApplication } from '../http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';

export const RequestIdEnvelopeSchema = Type.Object({
  error: Type.Object({ request_id: Type.String({ pattern: '^req_' }) }),
});

export const authenticatedApiKey: AuthenticatedApiKey = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  environment: 'development',
  scopes: ['writing.grade'],
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['production'],
};

export const gradePayload = {
  question: 'Describe the chart.',
  chart_type: 'Bar Chart',
  essay: 'The chart shows a clear trend.',
  image_url: 'https://example.com/chart.png',
};

export class WritingUserIdentityHarness {
  readonly replayMarker = {
    currentTimeSeconds: async () => Math.floor(Date.now() / 1_000),
    reserve: jest.fn(async () => true),
  };
  /** One shared window per API key, as Redis would hold it. */
  readonly failureBudgetState = new Map<string, number>();
  readonly failureBudgetReserves: UserAssertionFailureBudgetRequest[] = [];
  readonly failureBudget: UserAssertionFailureBudgetPort = {
    reserveFailure: async (
      request,
    ): Promise<UserAssertionFailureBudgetDecision> => {
      this.failureBudgetReserves.push(request);
      if (this.failureBudgetUnavailable) {
        throw new AppError({
          code: 'IDENTITY_PROVIDER_UNAVAILABLE',
          message: 'Identity provider is unavailable',
          retryable: true,
        });
      }
      const used = this.failureBudgetState.get(request.keyId) ?? 0;
      if (used >= request.limit) {
        return { allowed: false, retryAfterMs: 30_000 };
      }
      this.failureBudgetState.set(request.keyId, used + 1);
      return {
        allowed: true,
        reservation: {
          release: async () => {
            const current = this.failureBudgetState.get(request.keyId) ?? 0;
            this.failureBudgetState.set(
              request.keyId,
              Math.max(0, current - 1),
            );
          },
        },
      };
    },
  };
  failureBudgetUnavailable = false;
  rateLimitRpm = authenticatedApiKey.rateLimitRpm;
  jwksResolutions = 0;
  admissions = 0;
  concurrencyPermits = 0;
  app!: NestFastifyApplication;
  privateKey!: unknown;
  publicJwk!: Record<string, unknown>;
  capturedContext: RequestContext | undefined;
  identityConfig!: OrganizationIdentityConfig;
  identityConfigMissing = false;
  providerUnavailable = false;
  configStoreDown = false;
  environment = authenticatedApiKey.environment;
  monthlyRequestQuota: number | null = authenticatedApiKey.monthlyRequestQuota;
  hardStopOnQuota = authenticatedApiKey.hardStopOnQuota;
  readonly configRepository = {
    findActiveByOrganizationId: async () => {
      if (this.configStoreDown) {
        throw new Error('connection refused');
      }

      return this.identityConfigMissing ? null : this.identityConfig;
    },
  };
  readonly keyProvider: JwksKeyProviderPort = {
    validateRemote: async () => ({ keys: [] }),
    resolve: async () => {
      this.jwksResolutions += 1;
      if (this.providerUnavailable) {
        throw new AppError({
          code: 'IDENTITY_PROVIDER_UNAVAILABLE',
          message: 'Identity provider is unavailable',
          retryable: true,
        });
      }

      return { keys: [this.publicJwk] };
    },
  };
  readonly authenticator: ApiKeyAuthenticatorPort = {
    authenticate: async () => ({
      ...authenticatedApiKey,
      environment: this.environment,
      rateLimitRpm: this.rateLimitRpm,
      monthlyRequestQuota: this.monthlyRequestQuota,
      hardStopOnQuota: this.hardStopOnQuota,
    }),
    authenticateByHash: async () => {
      throw new Error('authenticateByHash is not used in this spec');
    },
  };
  readonly dispatcher: OperationDispatcherPort = {
    dispatch: async (
      operation: 'writing.task1.grade',
      _input: typeof gradePayload,
      context: RequestContext,
    ): Promise<DispatchResult<unknown>> => {
      this.capturedContext = context;
      return {
        operation,
        data: {},
        downstreamMs: 0,
      };
    },
  } as unknown as OperationDispatcherPort;
  readonly idempotencyService: IdempotencyServicePort = {
    async execute<T>(
      _input: IdempotencyExecutionInput,
      work: IdempotencyWork<T>,
      _decodeReplay: IdempotencyReplayDecoder<T>,
    ): Promise<IdempotencyExecution<T>> {
      return {
        result: await work({
          signal: AbortSignal.timeout(60_000),
          deadlineAt: new Date(Date.now() + 60_000),
        }),
        replay: false,
      };
    },
  };
  async init(): Promise<void> {
    useTestRuntimeConfiguration({ AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'false' });
    const generated = await generateKeyPair('RS256', { extractable: true });
    this.privateKey = generated.privateKey;
    this.publicJwk = {
      ...(await exportJWK(generated.publicKey)),
      alg: 'RS256',
      kid: 'rsa-1',
    };
    this.identityConfig = {
      organizationId: 'org_acme',
      issuer: 'https://acme.edu',
      jwksUrl: null,
      publicKeysJwks: { keys: [this.publicJwk] },
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
    };

    const moduleRef = await overrideOpenEndUserErasureFence(
      Test.createTestingModule({
        imports: [AppModule],
      }),
    )
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue(this.authenticator)
      .overrideProvider(OPERATION_DISPATCHER)
      .useValue(this.dispatcher)
      .overrideProvider(IDEMPOTENCY_SERVICE)
      .useValue(this.idempotencyService)
      .overrideProvider(GRADED_ADMISSION)
      .useValue({
        consume: async () => {
          this.admissions += 1;
          return { stage: 'admitted' };
        },
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => {
          this.concurrencyPermits += 1;
          return {
            allowed: true,
            lease: { release: async () => undefined },
          };
        },
      })
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue(this.configRepository)
      .overrideProvider(JWKS_KEY_PROVIDER)
      .useValue(this.keyProvider)
      .overrideProvider(USER_ASSERTION_REPLAY_MARKER)
      .useValue(this.replayMarker)
      .overrideProvider(USER_ASSERTION_FAILURE_BUDGET)
      .useValue(this.failureBudget)
      .compile();

    this.app = await bootTestHttpApplication(moduleRef);
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.environment = authenticatedApiKey.environment;
    this.rateLimitRpm = authenticatedApiKey.rateLimitRpm;
    this.monthlyRequestQuota = authenticatedApiKey.monthlyRequestQuota;
    this.hardStopOnQuota = authenticatedApiKey.hardStopOnQuota;
    this.capturedContext = undefined;
    this.identityConfigMissing = false;
    this.providerUnavailable = false;
    this.configStoreDown = false;
    this.failureBudgetUnavailable = false;
    this.failureBudgetState.clear();
    this.failureBudgetReserves.length = 0;
    this.jwksResolutions = 0;
    this.admissions = 0;
    this.concurrencyPermits = 0;
    this.replayMarker.reserve.mockClear();
    this.identityConfig = {
      ...this.identityConfig,
      jwksUrl: null,
      publicKeysJwks: { keys: [this.publicJwk] },
    };
  }

  async assertion(
    options: {
      readonly issuer?: string;
      readonly expiration?: number;
      readonly kid?: string;
      readonly jti?: string;
    } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'rsa-1' })
      .setIssuer(options.issuer ?? this.identityConfig.issuer)
      .setAudience('aihub')
      .setSubject('user_123')
      .setIssuedAt(now - 10)
      .setExpirationTime(options.expiration ?? now + 100)
      .setJti(options.jti ?? 'jti-http-1')
      .sign(this.privateKey as never);
  }

  apiKeyHeaders(identityValue?: string): Record<string, string> {
    return {
      host: 'localhost',
      'x-api-key': 'test-api-key',
      'idempotency-key': 'user-identity-test',
      ...(identityValue === undefined
        ? {}
        : { 'x-user-identity': identityValue }),
    };
  }
}
