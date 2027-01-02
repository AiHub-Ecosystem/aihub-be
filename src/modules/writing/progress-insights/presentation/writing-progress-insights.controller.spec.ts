import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { WritingV2ProgressInsightsResponseSchema } from '@/contracts/writing/v2/progress-insights';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { OUTSTANDING_QUOTA_RESERVATIONS } from '@/modules/gateway/graded-request/application/outstanding-quota-reservations';
import { API_KEY_AUTHENTICATOR } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { USER_IDENTITY_RESOLVER } from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { QUOTA_COUNTER } from '@/modules/metering/public/quota-counter';
import {
  USAGE_REPOSITORY,
  type UsageRecord,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { providerOrganizationId } from '../../../../../test/support/downstream/writing-v3-organization-id.testing';
import { fixtureJson } from '../../../../../test/support/fixtures/json-fixtures';
import { overrideMockDownstreamHttpClient } from '../../../../../test/support/gateway/mock-downstream-http-client.testing';
import { bootTestHttpApplication } from '../../../../../test/support/http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../../../../../test/support/privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

const PROVIDER_URL = 'https://ai-writing.test';
const ORGANIZATION_ID = 'org_progress_http';
const USER_ID = 'learner_progress_http';
const BASE_PATH = '/v2/ielts/writing/progress-insights';

function captureBody(name: string): Record<string, unknown> {
  const file = fixtureJson('ai-writing', name) as {
    response: { body: Record<string, unknown> };
  };
  return structuredClone(file.response.body);
}

const providerIdentity = {
  'x-aihub-organization-id': providerOrganizationId(ORGANIZATION_ID),
  'x-aihub-user-id': USER_ID,
  'x-aihub-user-identity-mode': 'declared_id',
};

const providerHeaders = (headers: Record<string, string>): boolean =>
  headers['authorization'] === undefined &&
  Object.entries(providerIdentity).every(
    ([name, value]) => headers[name] === value,
  );

const ProgressEnvelopeSchema = Type.Object({
  data: WritingV2ProgressInsightsResponseSchema,
  meta: Type.Object({ operation: Type.String(), request_id: Type.String() }),
});

describe('Writing /v2 Progress Insights HTTP flow', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let downstreamCalls = 0;
  let activeScopes: readonly string[] = ['writing.progress'];
  const usageRecords: UsageRecord[] = [];
  const admissionConsume = jest.fn(async () => ({
    stage: 'admitted' as const,
  }));
  const quotaIncrement = jest.fn(async () => 'counted' as const);
  const quotaRelease = jest.fn(async () => undefined);

  const get = (
    url: string,
    headers: Record<string, string> = {
      'x-api-key': 'progress-key',
      'x-user-identity': USER_ID,
    },
  ) => app.inject({ method: 'GET', url, headers });

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
      DOWNSTREAM_AI_WRITING_URL: PROVIDER_URL,
    });

    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();

    const moduleRef = await overrideMockDownstreamHttpClient(
      overrideOpenEndUserErasureFence(
        Test.createTestingModule({ imports: [AppModule] }),
      ),
      PROVIDER_URL,
      mockAgent,
    )
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue({
        beginAttempt: async () => 'test-dispatch-attempt',
        recordOutcome: async () => undefined,
      })
      .overrideProvider(USAGE_REPOSITORY)
      .useValue({
        insert: async (record: UsageRecord) => {
          usageRecords.push(record);
        },
      })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        authenticate: async ({
          environment,
        }: { environment: AihubEnvironment }) => ({
          organizationId: ORGANIZATION_ID,
          apiKeyId: 'ak_progress',
          environment,
          scopes: activeScopes,
          rateLimitRpm: 600,
          maxConcurrent: 20,
          monthlyRequestQuota: 100,
          hardStopOnQuota: false,
          allowedEnvironments: [environment],
        }),
      })
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue({
        resolve: async ({ organizationId }: { organizationId: string }) => ({
          userId: USER_ID,
          organizationId,
          scopes: [],
          mode: 'declared_id',
        }),
      })
      .overrideProvider(QUOTA_COUNTER)
      .useValue({
        read: async () => 0,
        increment: quotaIncrement,
        release: quotaRelease,
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(OUTSTANDING_QUOTA_RESERVATIONS)
      .useValue({ register: () => undefined, count: async () => 0 })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({ consume: admissionConsume })
      .compile();

    app = await bootTestHttpApplication(moduleRef);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    downstreamCalls = 0;
    activeScopes = ['writing.progress'];
    usageRecords.length = 0;
    admissionConsume.mockClear();
    quotaIncrement.mockClear();
    quotaRelease.mockClear();
  });

  it('serves the with-history capture, sends UUIDv5 identity headers, sets no-store, and bills one unit', async () => {
    mockAgent
      .get(PROVIDER_URL)
      .intercept({
        method: 'GET',
        path: '/progress-insights?task_type=task_2&limit=10',
        headers: providerHeaders,
      })
      .reply(200, () => {
        downstreamCalls += 1;
        return captureBody('progress_200_with_history.capture.json');
      });

    const response = await get(`${BASE_PATH}?task_type=task_2&limit=10`);

    expect(response.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = Value.Parse(ProgressEnvelopeSchema, response.json());
    expect(body.meta.operation).toBe('writing.v2.progress-insights.get');
    expect('status' in body.data).toBe(false);
    for (const hidden of ['"usage"', '"cost"', '"metrics"', '"message"']) {
      expect(response.payload).not.toContain(hidden);
    }
    expect(quotaIncrement).toHaveBeenCalledTimes(1);
    expect(usageRecords).toHaveLength(1);
    expect(usageRecords[0]).toMatchObject({
      operation: 'writing.v2.progress-insights.get',
      billableRequests: 1,
      meteringStatus: 'complete',
      outcome: 'success',
    });
  });

  it('defaults limit to 20 without task_type and bills NO_DATA as one complete unit with zero tokens', async () => {
    mockAgent
      .get(PROVIDER_URL)
      .intercept({
        method: 'GET',
        path: '/progress-insights?limit=20',
        headers: providerHeaders,
      })
      .reply(200, () => {
        downstreamCalls += 1;
        return captureBody('progress_200_no_data.capture.json');
      });

    const response = await get(BASE_PATH);

    expect(response.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = Value.Parse(ProgressEnvelopeSchema, response.json());
    expect(body.data).toMatchObject({ status: 'NO_DATA' });
    expect(quotaIncrement).toHaveBeenCalledTimes(1);
    expect(usageRecords).toHaveLength(1);
    expect(usageRecords[0]).toMatchObject({
      operation: 'writing.v2.progress-insights.get',
      billableRequests: 1,
      meteringStatus: 'complete',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
  });

  it.each([
    `${BASE_PATH}?unknown=1`,
    `${BASE_PATH}?limit=0`,
    `${BASE_PATH}?limit=51`,
    `${BASE_PATH}?limit=1.5`,
    `${BASE_PATH}?limit=abc`,
    `${BASE_PATH}?task_type=task_3`,
    `${BASE_PATH}?limit=10&limit=20`,
    `${BASE_PATH}?task_type=task_1&task_type=task_2`,
  ])(
    'refuses invalid query %s before admission, quota, or dispatch',
    async (url) => {
      const response = await get(url);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(admissionConsume).not.toHaveBeenCalled();
      expect(quotaIncrement).not.toHaveBeenCalled();
      expect(downstreamCalls).toBe(0);
      expect(usageRecords.filter((r) => r.billableRequests > 0)).toEqual([]);
    },
  );

  it('refuses a request missing X-User-Identity before quota or dispatch', async () => {
    const response = await get(BASE_PATH, { 'x-api-key': 'progress-key' });

    expect(response.statusCode).toBe(401);
    expect(admissionConsume).not.toHaveBeenCalled();
    expect(quotaIncrement).not.toHaveBeenCalled();
    expect(downstreamCalls).toBe(0);
    expect(usageRecords.filter((r) => r.billableRequests > 0)).toEqual([]);
  });

  it('refuses a key without writing.progress before quota or dispatch', async () => {
    activeScopes = ['writing.grade'];
    const response = await get(BASE_PATH);

    expect(response.statusCode).toBe(403);
    expect(admissionConsume).not.toHaveBeenCalled();
    expect(quotaIncrement).not.toHaveBeenCalled();
    expect(downstreamCalls).toBe(0);
    expect(usageRecords.filter((r) => r.billableRequests > 0)).toEqual([]);
  });

  it.each([BASE_PATH, '/v2/ielts/writing/progress-%69nsights'])(
    'answers HEAD %s with 404 before auth, quota, dispatch, or usage',
    async (url) => {
      const response = await app.inject({
        method: 'HEAD',
        url,
        headers: {
          'x-api-key': 'progress-key',
          'x-user-identity': USER_ID,
        },
      });

      expect(response.statusCode).toBe(404);
      expect(admissionConsume).not.toHaveBeenCalled();
      expect(quotaIncrement).not.toHaveBeenCalled();
      expect(downstreamCalls).toBe(0);
      expect(usageRecords).toEqual([]);
    },
  );

  it('maps provider 503 to AI_SERVICE_ERROR, never NO_DATA, and records no billable unit', async () => {
    mockAgent
      .get(PROVIDER_URL)
      .intercept({
        method: 'GET',
        path: '/progress-insights?limit=20',
        headers: providerHeaders,
      })
      .reply(503, {
        success: false,
        status_code: 503,
        error_code: 'service_unavailable',
        message: 'database unavailable',
        detail: 'internal',
        details: null,
      });

    const response = await get(BASE_PATH);

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'AI_SERVICE_ERROR', retryable: true },
    });
    expect(response.payload).not.toContain('NO_DATA');
    expect(response.payload).not.toContain('database unavailable');
    expect(quotaIncrement).not.toHaveBeenCalled();
    expect(usageRecords.filter((r) => r.billableRequests > 0)).toEqual([]);
  });
});
