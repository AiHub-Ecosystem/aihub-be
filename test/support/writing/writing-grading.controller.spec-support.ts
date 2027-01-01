import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { type Static, type TSchema, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { generateRequestId } from '@/common/request-context/request-id';
import { GradeResponseSchema } from '@/contracts/writing/grading';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { OPERATION_SUSPENSION } from '@/modules/gateway/admission/application/operation-suspension.port';
import { SANDBOX_DISPATCH_BUDGET } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { API_KEY_AUTHENTICATOR } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import {
  QUOTA_COUNTER,
  type QuotaCounterPort,
} from '@/modules/metering/public/quota-counter';
import { fixtureJson } from '../fixtures/json-fixtures';
import { interceptWritingTask1 } from '../gateway/graded-request-chain.spec-support';
import { registerTestHttpApplication } from '../http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';

export const Task1FixtureSchema = Type.Object(
  {
    question: Type.String(),
    url: Type.String(),
    topic: Type.String(),
    essay: Type.String(),
  },
  { additionalProperties: false },
);
export const Task2FixtureSchema = Type.Object(
  {
    question: Type.String(),
    topic: Type.String(),
    essay: Type.String(),
  },
  { additionalProperties: false },
);
export const GradingResponseSchema = Type.Object({
  data: GradeResponseSchema,
  meta: Type.Object({
    request_id: Type.String(),
    service: Type.String(),
    operation: Type.String(),
    timing: Type.Object({
      downstream_ms: Type.Number(),
      gateway_overhead_ms: Type.Number(),
      total_ms: Type.Number(),
    }),
  }),
});

export function fixture<T extends TSchema>(name: string, schema: T): Static<T> {
  return Value.Parse(schema, fixtureJson('ai-writing', name));
}

export function rawFixture(name: string): unknown {
  return fixtureJson('ai-writing', name);
}

export function gradingResponse(response: { json(): unknown }) {
  return Value.Parse(GradingResponseSchema, response.json());
}

export function expectErrorCode(
  response: { json(): unknown },
  code: string,
): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

export const task1Request = fixture(
  'grade-task1.request.json',
  Task1FixtureSchema,
);
export const task2Request = fixture(
  'grade-task2.request.json',
  Task2FixtureSchema,
);

export function createSharedIdempotencyRepository(): InMemoryIdempotencyRepository {
  return new InMemoryIdempotencyRepository();
}

export interface WritingGradingHarnessOptions {
  readonly idempotency?: InMemoryIdempotencyRepository;
  readonly databaseScope?: 'production' | 'sandbox';
  readonly task1Response?: () => unknown;
}

export class WritingGradingHarness {
  app!: NestFastifyApplication;
  mockAgent!: MockAgent;
  task1DownstreamCalls = 0;
  task2DownstreamCalls = 0;
  dispatchAttemptCalls = 0;
  quotaCount = 0;
  retryBudgetUnavailableCalls = 0;
  admissionUnavailable = false;
  readonly seenRetryKeys = new Set<string>();

  constructor(private readonly options: WritingGradingHarnessOptions = {}) {}

  async init(): Promise<void> {
    const databaseScope = this.options.databaseScope ?? 'production';
    useTestRuntimeConfiguration(
      databaseScope === 'sandbox'
        ? {
            AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'false',
            AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
            AIHUB_SANDBOX_HOST: 'sandbox.test',
            DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
            DOWNSTREAM_AI_WRITING_URL: 'https://ai-writing.test',
          }
        : {
            AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
            AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
            AIHUB_PRODUCTION_HOST: 'production.test',
            DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
            DOWNSTREAM_AI_WRITING_URL: 'https://ai-writing.test',
          },
    );

    this.mockAgent = new MockAgent();
    this.mockAgent.disableNetConnect();
    const pool = this.mockAgent.get('https://ai-writing.test');
    interceptWritingTask1(this.mockAgent, () => {
      this.task1DownstreamCalls += 1;
      return (
        this.options.task1Response?.() ??
        rawFixture('grade-task1.response.json')
      );
    });
    pool
      .intercept({
        method: 'POST',
        path: '/v1/grading-feedback-task2',
        body: JSON.stringify({
          question: task2Request.question,
          topic: task2Request.topic,
          essay: task2Request.essay,
        }),
        // ADR-0289: the configured legacy token is never sent.
        headers: (headers: Record<string, string>) =>
          headers['authorization'] === undefined,
      })
      .reply(200, () => {
        this.task2DownstreamCalls += 1;
        return rawFixture('grade-task2.response.json');
      })
      .persist();

    const moduleRef = await overrideOpenEndUserErasureFence(
      Test.createTestingModule({
        imports: [AppModule],
      }),
    )
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient('https://ai-writing.test', this.mockAgent),
      )
      .overrideProvider(IDEMPOTENCY_REPOSITORY)
      .useValue(this.options.idempotency ?? new InMemoryIdempotencyRepository())
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue({
        beginAttempt: async () => {
          this.dispatchAttemptCalls += 1;
          return `test-dispatch-attempt-${this.dispatchAttemptCalls}`;
        },
        recordOutcome: async () => undefined,
      })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        async authenticate({ environment }: { environment: AihubEnvironment }) {
          return {
            organizationId: 'org_quota_replay',
            apiKeyId: 'ak_quota_replay',
            environment,
            scopes: ['writing.grade'],
            rateLimitRpm: 600,
            maxConcurrent: 20,
            monthlyRequestQuota: 1,
            hardStopOnQuota: true,
            allowedEnvironments: [environment],
          };
        },
      })
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue({
        async resolve({ organizationId, generate, value }) {
          if (value?.startsWith('signed:') === true) {
            return {
              userId: value.slice('signed:'.length),
              organizationId,
              scopes: [],
              mode: 'signed_assertion',
            };
          }
          return {
            userId: value ?? generate(),
            organizationId,
            scopes: [],
            mode: 'declared_id',
          };
        },
      } satisfies UserIdentityResolverPort)
      .overrideProvider(QUOTA_COUNTER)
      .useValue({
        read: async () => this.quotaCount,
        increment: async () => {
          this.quotaCount += 1;
          return 'counted' as const;
        },
        release: async () => undefined,
      } satisfies QuotaCounterPort)
      .overrideProvider(OPERATION_SUSPENSION)
      .useValue({ isSuspended: async () => false })
      .overrideProvider(SANDBOX_DISPATCH_BUDGET)
      .useValue({
        reserve: async () => true,
        release: async () => undefined,
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({
        consume: async ({
          idempotencyKey,
          monthlyRequestQuota,
        }: {
          idempotencyKey?: string;
          monthlyRequestQuota: number | null;
        }) => {
          if (this.admissionUnavailable) {
            throw new AppError({
              code: 'REDIS_UNAVAILABLE',
              message: 'Grading controls are temporarily unavailable',
              retryable: true,
              retryAfterMs: 1_000,
            });
          }
          if (idempotencyKey === 'redis-outage-task2-key') {
            this.retryBudgetUnavailableCalls += 1;
            throw new AppError({
              code: 'REDIS_UNAVAILABLE',
              message: 'Grading controls are temporarily unavailable',
              retryable: true,
              retryAfterMs: 1_000,
            });
          }
          if (idempotencyKey === 'storm-task2-key') {
            if (this.seenRetryKeys.has(idempotencyKey)) {
              return { stage: 'retry_budget', retryAfterMs: 60_250 };
            }
            this.seenRetryKeys.add(idempotencyKey);
          }
          if (
            monthlyRequestQuota !== null &&
            this.quotaCount >= monthlyRequestQuota
          ) {
            return { stage: 'quota', quota: monthlyRequestQuota };
          }
          return { stage: 'admitted' };
        },
      })
      .compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    registerTestHttpApplication(this.app);
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}
