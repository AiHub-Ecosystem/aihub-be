import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Tracer } from '@opentelemetry/api';
import { MockAgent, FormData as UndiciFormData } from 'undici/index.js';
import {
  allowAllConcurrencyAndAdmission,
  createSpeakingTestApp,
} from './speaking-grading.controller.spec-support';

import { AppModule } from '@/app.module';
import { isRecord } from '@/common/is-record';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ORGANIZATION_IDENTITY_CONFIG_REPOSITORY } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { LOCAL_DEVELOPMENT_ORGANIZATION_ID } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { METERING_FINALIZER } from '@/modules/metering/public/metering-finalizer';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  SPEAKING_V2_RESULT_OWNERSHIP,
  type SpeakingV2ResultKind,
  type SpeakingV2ResultOwner,
  type SpeakingV2ResultOwnershipPort,
} from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import { aiSpeakingFixture } from '../fixtures/json-fixtures';
import { overrideOpenEndUserErasureFence } from '../privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';
import { currentSpeakingV2Fixture, resultWithId } from './speaking-v2-fixtures';

export const PROVIDER = 'https://ai-speaking.test';
export const PROVIDER_AUTH = {
  'x-client-id': 'speaking-client',
  'x-secret-key': 'speaking-secret',
};

export const LOCAL_OWNER: SpeakingV2ResultOwner = {
  organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
  environment: 'development',
  endUserId: 'local-development',
};

export class FakeResultOwnership implements SpeakingV2ResultOwnershipPort {
  readonly rows = new Set<string>();
  failWrites = false;
  eraseByEndUser = jest.fn(async (_input, _limit) => 0);
  countByEndUser = jest.fn(async (_input) => 0);

  /** Seeds a row for the local-development caller unless another owner is named. */
  seed(
    kind: SpeakingV2ResultKind,
    id: string,
    owner: SpeakingV2ResultOwner = LOCAL_OWNER,
  ): void {
    this.rows.add(this.key(owner, kind, id));
  }

  holds(
    kind: SpeakingV2ResultKind,
    id: string,
    owner: SpeakingV2ResultOwner = LOCAL_OWNER,
  ): boolean {
    return this.rows.has(this.key(owner, kind, id));
  }

  private key(
    owner: SpeakingV2ResultOwner,
    kind: SpeakingV2ResultKind,
    id: string,
  ): string {
    return JSON.stringify([
      owner.organizationId,
      owner.environment,
      owner.endUserId,
      kind,
      id,
    ]);
  }

  async record(
    owner: SpeakingV2ResultOwner,
    kind: SpeakingV2ResultKind,
    id: string,
  ): Promise<void> {
    if (this.failWrites) throw databaseUnavailableError();
    this.rows.add(this.key(owner, kind, id));
  }

  async findOwnedIds(
    owner: SpeakingV2ResultOwner,
    kind: SpeakingV2ResultKind,
    ids: readonly string[],
  ): Promise<readonly string[]> {
    return ids.filter((id) => this.rows.has(this.key(owner, kind, id)));
  }
}

export function jsonBody(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed: unknown = JSON.parse(value);
  return isRecord(parsed) ? parsed : undefined;
}

export function headerOf(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

export function multipartPayload(
  fields: Readonly<Record<string, string>>,
  audio: Buffer,
): { payload: Buffer; contentType: string } {
  const boundary = '----aihub-speaking-v2-boundary';
  const parts: Buffer[] = Object.entries(fields).map(([name, value]) =>
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8',
    ),
  );
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="answer.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      'utf8',
    ),
    audio,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  );
  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export function payloadJson(response: { readonly payload: string }): unknown {
  const body: unknown = JSON.parse(response.payload);
  return body;
}

/** The ID a provider fault puts in a result meant for another resource. */
export const FOREIGN_RESULT_ID = 'other-organization-result';

interface SentResponse {
  readonly statusCode: number;
  readonly payload: string;
}

export class SpeakingV2Harness {
  app!: NestFastifyApplication;
  mockAgent!: MockAgent;
  outboundForm: UndiciFormData | undefined;
  outboundJson: Record<string, unknown> | undefined;
  outboundHeaders: unknown;
  providerCalls = 0;
  /** Makes the provider answer a result with another resource's ID. */
  resultIdOverride: string | undefined;
  ownership!: FakeResultOwnership;
  monthlyRequestQuota: number | null = null;
  rateLimitRpm = 60;
  maxConcurrent = 2;
  /** Distinguishes admission keys between tests that share one Redis. */
  callerSuffix = '';
  endUserId = 'local-development';
  admissionConsume!: jest.SpiedFunction<GradedAdmissionPort['consume']>;
  readonly meteringFinalized: unknown[] = [];
  provider(
    method: 'GET' | 'POST',
    path: string,
    statusCode: number,
    body: Record<string, unknown> | (() => Record<string, unknown>),
  ): void {
    this.mockAgent
      .get(PROVIDER)
      .intercept({ method, path, headers: PROVIDER_AUTH })
      .reply((options) => {
        this.providerCalls += 1;
        this.outboundHeaders = options.headers;
        if (options.body instanceof UndiciFormData) {
          this.outboundForm = options.body;
        } else {
          this.outboundJson = jsonBody(options.body);
        }
        return {
          statusCode,
          data: typeof body === 'function' ? body() : body,
        };
      })
      .persist();
  }

  /** Answers an aggregation for the ID it was asked for, as the provider does. */
  private aggregationProvider(
    path: string,
    fixture: string,
    idField: 'part_result_id' | 'test_id',
  ): void {
    this.provider('POST', path, 200, () =>
      resultWithId(
        fixture,
        idField,
        this.resultIdOverride ?? this.outboundJson?.[idField],
      ),
    );
  }

  /** Answers a stored-result read with the ID in its path. */
  private storedResultProvider(
    collection: 'responses' | 'parts' | 'tests',
    id: string,
    fixture: string,
    idField: 'response_id' | 'part_result_id' | 'test_id',
  ): void {
    this.provider('GET', `/api/v2/speaking/${collection}/${id}`, 200, () =>
      resultWithId(fixture, idField, this.resultIdOverride ?? id),
    );
  }

  async init(
    options: (
      | { readonly admission?: 'stub' }
      | {
          readonly admission: 'redis';
          readonly redisUrl: string;
          readonly databaseUrl: string;
          readonly runtimeScope?: 'production' | 'sandbox';
        }
    ) & { readonly tracer?: Tracer } = {},
  ): Promise<void> {
    const realAdmission = options.admission === 'redis';
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: realAdmission ? 'false' : 'true',
      ...(realAdmission
        ? {
            AIHUB_RUNTIME_DATABASE_SCOPE: options.runtimeScope ?? 'production',
            AIHUB_PRODUCTION_HOST:
              (options.runtimeScope ?? 'production') === 'production'
                ? 'api.aihub.test'
                : undefined,
            AIHUB_SANDBOX_HOST:
              options.runtimeScope === 'sandbox'
                ? 'sandbox.aihub.test'
                : undefined,
            REDIS_URL: options.redisUrl,
            DATABASE_URL: options.databaseUrl,
            CONTROL_PLANE_DATABASE_URL: options.databaseUrl,
            CONTROL_PLANE_READ_DATABASE_URL: options.databaseUrl,
          }
        : {}),
      DOWNSTREAM_AI_SPEAKING_URL: PROVIDER,
      DOWNSTREAM_AI_SPEAKING_CLIENT_ID: 'speaking-client',
      DOWNSTREAM_AI_SPEAKING_SECRET_KEY: 'speaking-secret',
    });

    this.mockAgent = new MockAgent();
    this.ownership = new FakeResultOwnership();
    this.mockAgent.disableNetConnect();
    this.provider(
      'POST',
      '/api/v2/speaking/questions/grading',
      200,
      currentSpeakingV2Fixture('grading-v2-question-post.200.json'),
    );
    this.aggregationProvider(
      '/api/v2/speaking/parts/grading',
      'grading-v2-part-post.200.json',
      'part_result_id',
    );
    this.aggregationProvider(
      '/api/v2/speaking/tests/grading',
      'grading-v2-test-post.200.json',
      'test_id',
    );
    this.storedResultProvider(
      'responses',
      'resp-1',
      'grading-v2-question-get.200.json',
      'response_id',
    );
    this.storedResultProvider(
      'parts',
      'part-1',
      'grading-v2-part-get.200.json',
      'part_result_id',
    );
    this.storedResultProvider(
      'tests',
      'test-1',
      'grading-v2-test-get.200.json',
      'test_id',
    );
    this.provider(
      'GET',
      '/api/v2/speaking/responses/missing',
      404,
      aiSpeakingFixture('grading-v2-not-found.404.json'),
    );

    let builder = overrideOpenEndUserErasureFence(
      Test.createTestingModule({ imports: [AppModule] }),
    )
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        authenticate: async ({ environment }) => ({
          organizationId: this.callerOrganization(
            environment === 'sandbox' ? 'sandbox' : 'production',
          ),
          apiKeyId: this.callerApiKeyId(
            environment === 'sandbox' ? 'sandbox' : 'production',
          ),
          environment,
          scopes: ['speaking.grade'],
          rateLimitRpm: this.rateLimitRpm,
          maxConcurrent: this.maxConcurrent,
          monthlyRequestQuota: this.monthlyRequestQuota,
          hardStopOnQuota: true,
          allowedEnvironments: [environment],
        }),
        authenticateByHash: async () => {
          throw new Error('authenticateByHash is not used in this spec');
        },
      } satisfies ApiKeyAuthenticatorPort)
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue({ findActiveByOrganizationId: async () => null })
      .overrideProvider(SPEAKING_V2_RESULT_OWNERSHIP)
      .useValue(this.ownership)
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          { 'ai-speaking': PROVIDER, 'ai-writing': 'https://ai-writing.test' },
          this.mockAgent,
          { 'ai-speaking': PROVIDER_AUTH },
        ),
      )
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(METERING_FINALIZER)
      .useValue({
        finalize: async (record: unknown) => {
          this.meteringFinalized.push(record);
          return 'landed';
        },
      });
    // Stub-mode specs keep the real resolver, which generates a guest id when
    // no x-user-identity is sent; only real admission needs a fixed caller.
    if (realAdmission) {
      builder = builder.overrideProvider(USER_IDENTITY_RESOLVER).useValue({
        resolve: async ({
          organizationId,
          value,
        }: Parameters<UserIdentityResolverPort['resolve']>[0]) => ({
          userId: value ?? this.endUserId,
          organizationId,
          scopes: [],
          mode: 'declared_id' as const,
        }),
      });
    }
    const admissionBuilder = realAdmission
      ? builder
      : allowAllConcurrencyAndAdmission(builder);
    const moduleRef = await admissionBuilder.compile();

    this.app = createSpeakingTestApp(moduleRef, options.tracer);
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
    this.admissionConsume = jest.spyOn(
      this.app.get<GradedAdmissionPort>(GRADED_ADMISSION),
      'consume',
    );
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  /** The Organization the authenticated caller belongs to, as admission keys it. */
  callerOrganization(
    environment: 'production' | 'sandbox' = 'production',
  ): string {
    return `${environment === 'sandbox' ? 'org_sandbox' : 'org_production'}${this.callerSuffix}`;
  }

  /** The API key the authenticated caller presents, as admission keys it. */
  callerApiKeyId(environment: 'production' | 'sandbox' = 'production'): string {
    return `${environment === 'sandbox' ? 'ak_sandbox' : 'ak_production'}${this.callerSuffix}`;
  }

  /** The monthly quota each admitted request handed to graded admission. */
  admittedQuotas(): (number | null)[] {
    return this.admissionConsume.mock.calls.map(
      ([request]) => request.monthlyRequestQuota,
    );
  }

  /** The three stored-result reads, one after another, as status and body. */
  async readStoredResults(
    headers: Record<string, string>,
  ): Promise<{ readonly status: number; readonly body: unknown }[]> {
    const results: { readonly status: number; readonly body: unknown }[] = [];
    for (const url of [
      '/v2/ielts/speaking/responses/resp-1',
      '/v2/ielts/speaking/parts/part-1',
      '/v2/ielts/speaking/tests/test-1',
    ]) {
      const response = await this.app.inject({ method: 'GET', url, headers });
      results.push({
        status: response.statusCode,
        body: payloadJson(response),
      });
    }
    return results;
  }

  /** The status codes of the three stored-result reads. */
  async readStoredResultStatuses(
    headers: Record<string, string>,
  ): Promise<number[]> {
    return (await this.readStoredResults(headers)).map(
      (result) => result.status,
    );
  }

  /** Owns the three stored results the read paths return, for one caller. */
  seedStoredResults(owner?: SpeakingV2ResultOwner): void {
    this.ownership.rows.clear();
    const stored = [
      ['response', 'resp-1'],
      ['part', 'part-1'],
      ['test', 'test-1'],
    ] as const;
    for (const [kind, id] of stored) this.ownership.seed(kind, id, owner);
  }

  reset(): void {
    this.outboundForm = undefined;
    this.outboundJson = undefined;
    this.outboundHeaders = undefined;
    this.providerCalls = 0;
    this.resultIdOverride = undefined;
    this.monthlyRequestQuota = null;
    this.rateLimitRpm = 60;
    this.maxConcurrent = 2;
    this.callerSuffix = '';
    this.endUserId = 'local-development';
    this.admissionConsume?.mockClear();
    this.ownership.failWrites = false;
    this.meteringFinalized.length = 0;
    this.seedStoredResults();
  }
}

/**
 * Sends a request while the provider answers for another resource, and
 * checks that nothing of that result is returned or recorded as owned.
 */
export async function expectForeignResultRefused(
  harness: SpeakingV2Harness,
  send: () => Promise<SentResponse>,
): Promise<void> {
  harness.resultIdOverride = FOREIGN_RESULT_ID;
  const record = jest.spyOn(harness.ownership, 'record');
  try {
    const response = await send();

    expect(response.statusCode).toBe(502);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
    });
    expect(response.payload).not.toContain(FOREIGN_RESULT_ID);
    expect(response.payload).not.toContain('overall_feedback');
    expect(harness.providerCalls).toBe(1);
    expect(record).not.toHaveBeenCalled();
  } finally {
    record.mockRestore();
  }
}
