import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { MockAgent, FormData as UndiciFormData } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { registerBodySizeGuard } from '@/common/http/hooks/body-size.hook';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { isRecord } from '@/common/is-record';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { generateRequestId } from '@/common/request-context/request-id';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ORGANIZATION_IDENTITY_CONFIG_REPOSITORY } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { LOCAL_DEVELOPMENT_ORGANIZATION_ID } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { METERING_FINALIZER } from '@/modules/metering/public/metering-finalizer';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  SPEAKING_V2_RESULT_OWNERSHIP,
  type SpeakingV2ResultKind,
  type SpeakingV2ResultOwner,
  type SpeakingV2ResultOwnershipPort,
} from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import { SpeakingV2WorkflowEngine } from '@/modules/speaking/grading/application/speaking-v2-workflow-engine';
import { registerSpeakingMultipartParser } from '@/modules/speaking/grading/presentation/fastify-speaking-multipart.parser';
import { aiSpeakingFixture } from '../../../../../test/support/fixtures/json-fixtures';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

const PROVIDER = 'https://ai-speaking.test';
const PROVIDER_AUTH = {
  'x-client-id': 'speaking-client',
  'x-secret-key': 'speaking-secret',
};

function currentSpeakingV2Fixture(name: string): Record<string, unknown> {
  const body = aiSpeakingFixture(name);
  const data = body['data'];
  if (!isRecord(data)) throw new Error(`Fixture ${name} has no data object`);
  data['error_priority'] = [];
  return body;
}

const LOCAL_OWNER: SpeakingV2ResultOwner = {
  organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
  environment: 'development',
  endUserId: 'local-development',
};

class FakeResultOwnership implements SpeakingV2ResultOwnershipPort {
  readonly rows = new Set<string>();
  failWrites = false;
  eraseByEndUser = jest.fn(async () => 0);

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

function jsonBody(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed: unknown = JSON.parse(value);
  return isRecord(parsed) ? parsed : undefined;
}

function headerOf(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function multipartPayload(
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

function payloadJson(response: { readonly payload: string }): unknown {
  const body: unknown = JSON.parse(response.payload);
  return body;
}

describe('Speaking v2 HTTP flow', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let outboundForm: UndiciFormData | undefined;
  let outboundJson: Record<string, unknown> | undefined;
  let outboundHeaders: unknown;
  let providerCalls = 0;
  let ownership: FakeResultOwnership;
  const meteringFinalized: unknown[] = [];

  function provider(
    method: 'GET' | 'POST',
    path: string,
    statusCode: number,
    body: Record<string, unknown>,
  ): void {
    mockAgent
      .get(PROVIDER)
      .intercept({ method, path, headers: PROVIDER_AUTH })
      .reply((options) => {
        providerCalls += 1;
        outboundHeaders = options.headers;
        if (options.body instanceof UndiciFormData) {
          outboundForm = options.body;
        } else {
          outboundJson = jsonBody(options.body);
        }
        return { statusCode, data: body };
      })
      .persist();
  }

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      DOWNSTREAM_AI_SPEAKING_URL: PROVIDER,
      DOWNSTREAM_AI_SPEAKING_CLIENT_ID: 'speaking-client',
      DOWNSTREAM_AI_SPEAKING_SECRET_KEY: 'speaking-secret',
    });

    mockAgent = new MockAgent();
    ownership = new FakeResultOwnership();
    mockAgent.disableNetConnect();
    provider(
      'POST',
      '/api/v2/speaking/questions/grading',
      200,
      currentSpeakingV2Fixture('grading-v2-question-post.200.json'),
    );
    provider(
      'POST',
      '/api/v2/speaking/parts/grading',
      200,
      currentSpeakingV2Fixture('grading-v2-part-post.200.json'),
    );
    provider(
      'POST',
      '/api/v2/speaking/tests/grading',
      200,
      currentSpeakingV2Fixture('grading-v2-test-post.200.json'),
    );
    provider(
      'GET',
      '/api/v2/speaking/responses/resp-1',
      200,
      currentSpeakingV2Fixture('grading-v2-question-get.200.json'),
    );
    provider(
      'GET',
      '/api/v2/speaking/parts/part-1',
      200,
      currentSpeakingV2Fixture('grading-v2-part-get.200.json'),
    );
    provider(
      'GET',
      '/api/v2/speaking/tests/test-1',
      200,
      currentSpeakingV2Fixture('grading-v2-test-get.200.json'),
    );
    provider(
      'GET',
      '/api/v2/speaking/responses/missing',
      404,
      aiSpeakingFixture('grading-v2-not-found.404.json'),
    );

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        authenticate: async ({ environment }) => ({
          organizationId: 'org_production',
          apiKeyId: 'ak_production',
          environment,
          scopes: ['speaking.grade'],
          rateLimitRpm: 60,
          maxConcurrent: 2,
          monthlyRequestQuota: null,
          hardStopOnQuota: true,
          allowedEnvironments: ['production'],
        }),
      } satisfies ApiKeyAuthenticatorPort)
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue({ findActiveByOrganizationId: async () => null })
      .overrideProvider(SPEAKING_V2_RESULT_OWNERSHIP)
      .useValue(ownership)
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          { 'ai-speaking': PROVIDER, 'ai-writing': 'https://ai-writing.test' },
          mockAgent,
          { 'ai-speaking': PROVIDER_AUTH },
        ),
      )
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(METERING_FINALIZER)
      .useValue({
        finalize: async (record: unknown) => {
          meteringFinalized.push(record);
        },
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({ consume: async () => ({ stage: 'admitted' }) })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        bodyLimit: 1024 * 1024,
        genReqId: () => generateRequestId(),
      }),
    );
    registerSpeakingMultipartParser(app.getHttpAdapter().getInstance());
    registerBodySizeGuard(app.getHttpAdapter().getInstance());
    registerRequestLifecycle(app.getHttpAdapter().getInstance());
    registerSecurityHeaders(app.getHttpAdapter().getInstance());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    outboundForm = undefined;
    outboundJson = undefined;
    outboundHeaders = undefined;
    providerCalls = 0;
    ownership.rows.clear();
    ownership.failWrites = false;
    meteringFinalized.length = 0;
    ownership.seed('response', 'resp-1');
    ownership.seed('part', 'part-1');
    ownership.seed('test', 'test-1');
  });

  afterAll(async () => {
    await app.close();
  });

  it('grades a question: public test_type out, identity in headers, no user_id, no private fields back', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        test_type: 'full_test',
        part_result_id: 'part-1',
      },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(payloadJson(response)).toMatchObject({
      data: {
        meta: { result_type: 'question_result', test_type: 'full_test' },
      },
      meta: { operation: 'speaking.v2.question-grading' },
    });
    expect(response.payload).toContain('"transcript":{"text":"');
    expect(response.payload).toContain(
      '"criteria":{"fluency_coherence":{"summary":',
    );
    expect(outboundForm?.get('part')).toBe('1');
    expect(outboundForm?.get('question_id')).toBe('p1_hometown');
    expect(outboundForm?.get('test_type')).toBe('Full-test');
    expect(outboundForm?.get('part_result_id')).toBe('part-1');
    expect(ownership.holds('response', '[redacted]')).toBe(true);
    expect(outboundForm?.get('user_id')).toBeNull();
    expect(headerOf(outboundHeaders, 'x-aihub-user-id')).toBe(
      'local-development',
    );
    expect(headerOf(outboundHeaders, 'x-aihub-organization-id')).toEqual(
      expect.any(String),
    );
    expect(headerOf(outboundHeaders, 'x-aihub-user-identity-mode')).toEqual(
      expect.any(String),
    );
    for (const hidden of ['user_id', 'codebook', 'pronunciation_detail']) {
      expect(response.payload).not.toContain(hidden);
    }
    expect(response.payload).not.toContain('speaking-secret');
  });

  it('requires the identity issued at question grading to read the stored result', async () => {
    const resultId = '[redacted]';
    provider(
      'GET',
      `/api/v2/speaking/responses/${encodeURIComponent(resultId)}`,
      200,
      currentSpeakingV2Fixture('grading-v2-question-get.200.json'),
    );
    const headers = {
      host: 'api.aihubproduction.com',
      'x-api-key': 'production-key',
    };
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const grade = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { ...headers, 'content-type': request.contentType },
      payload: request.payload,
    });
    expect(grade.statusCode).toBe(200);
    expect(payloadJson(grade)).toMatchObject({
      data: { meta: { response_id: resultId } },
    });
    const identity = grade.headers['x-user-identity'];
    if (typeof identity !== 'string') throw new Error('Missing generated ID');
    expect(headerOf(outboundHeaders, 'x-aihub-user-id')).toBe(identity);

    const url = `/v2/ielts/speaking/responses/${encodeURIComponent(resultId)}`;
    const missing = await app.inject({ method: 'GET', url, headers });
    expect(missing.statusCode).toBe(401);
    const foreign = await app.inject({
      method: 'GET',
      url,
      headers: { ...headers, 'x-user-identity': 'someone-else' },
    });
    expect(foreign.statusCode).toBe(404);
    const owner = await app.inject({
      method: 'GET',
      url,
      headers: { ...headers, 'x-user-identity': identity },
    });
    expect(owner.statusCode).toBe(200);
    expect(headerOf(outboundHeaders, 'x-aihub-user-id')).toBe(identity);
  });

  it.each([
    ['a v1-only field', { transcript: 'text' }],
    ['the v1 test_type spelling', { test_type: 'Practice' }],
    ['a user_id field', { user_id: 'someone-else' }],
  ])('refuses a question grade with %s', async (_label, extra) => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown', ...extra },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(outboundForm).toBeUndefined();
  });

  it('aggregates a Part and converts test_type for the provider', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-1', test_type: 'practice' },
    });

    expect(response.statusCode).toBe(200);
    expect(payloadJson(response)).toMatchObject({
      data: { meta: { result_type: 'part_result' } },
      meta: { operation: 'speaking.v2.part-grading' },
    });
    expect(outboundJson).toEqual({
      part_result_id: 'part-1',
      test_type: 'Practice',
    });
  });

  it('checks aggregation IDs before dispatch and records the claimed identifiers on success', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-2', response_ids: ['unowned'] },
    });
    expect(denied.statusCode).toBe(404);
    expect(payloadJson(denied)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(outboundJson).toBeUndefined();

    const allowed = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: {
        part_result_id: 'part-2',
        test_id: 'test-2',
        response_ids: ['resp-1'],
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect(ownership.holds('part', 'part-2')).toBe(true);
    expect(ownership.holds('test', 'test-2')).toBe(true);
  });

  it.each([
    ['another Organization', { ...LOCAL_OWNER, organizationId: 'other-org' }],
    ['another End-User', { ...LOCAL_OWNER, endUserId: 'other-user' }],
    ['another environment', { ...LOCAL_OWNER, environment: 'sandbox' }],
  ])('treats an id recorded for %s as not found', async (_label, other) => {
    ownership.seed('response', 'foreign-resp', other);
    ownership.seed('part', 'foreign-part', other);
    ownership.seed('test', 'foreign-test', other);

    for (const path of [
      'responses/foreign-resp',
      'parts/foreign-part',
      'tests/foreign-test',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: `/v2/ielts/speaking/${path}`,
      });
      expect(response.statusCode).toBe(404);
    }
    const aggregation = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-9', part_result_ids: ['foreign-part'] },
    });
    expect(aggregation.statusCode).toBe(404);
    expect(outboundHeaders).toBeUndefined();
    expect(outboundJson).toBeUndefined();
  });

  it('grades again on a retry after a failed record: AIHUB keeps no replay for Speaking /v2', async () => {
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/v2/ielts/speaking/parts/grade',
        headers: { 'content-type': 'application/json' },
        payload: { part_result_id: 'part-retry', response_ids: ['resp-1'] },
      });

    ownership.failWrites = true;
    expect((await send()).statusCode).toBe(503);
    expect(providerCalls).toBe(1);
    expect(meteringFinalized).toEqual([]);
    expect(ownership.holds('part', 'part-retry')).toBe(false);

    ownership.failWrites = false;
    expect((await send()).statusCode).toBe(200);
    expect(providerCalls).toBe(2);
    expect(ownership.holds('part', 'part-retry')).toBe(true);
    expect(meteringFinalized).toHaveLength(1);
  });

  it.each([
    [
      '/v2/ielts/speaking/parts/grade',
      { part_result_id: 'part-9', response_ids: ['resp-1'] },
    ],
    [
      '/v2/ielts/speaking/tests/grade',
      { test_id: 'test-9', part_result_ids: ['part-1'] },
    ],
  ])(
    'fails closed without metering when an aggregation at %s cannot be recorded',
    async (url, payload) => {
      ownership.failWrites = true;
      const response = await app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(response.statusCode).toBe(503);
      expect(payloadJson(response)).toMatchObject({
        error: { code: 'DATABASE_UNAVAILABLE', retryable: true },
      });
      expect(meteringFinalized).toEqual([]);
    },
  );

  it('fails closed with retryable DATABASE_UNAVAILABLE when a successful grade cannot be recorded', async () => {
    ownership.failWrites = true;
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });
    expect(response.statusCode).toBe(503);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'DATABASE_UNAVAILABLE', retryable: true },
    });
    expect(meteringFinalized).toEqual([]);
  });

  it.each([
    ['responses/unowned', 'response'],
    ['parts/unowned-part', 'part'],
    ['tests/unowned-test', 'test'],
  ])('does not forward an unowned GET identifier: %s', async (path) => {
    const response = await app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
    });
    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(outboundHeaders).toBeUndefined();
  });

  it('checks every Test aggregation ID before forwarding', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: {
        test_id: 'test-2',
        part_result_ids: ['part-1', 'unowned-part'],
      },
    });
    expect(response.statusCode).toBe(404);
    expect(outboundJson).toBeUndefined();
  });

  it('aggregates a Test, and refuses one that names nothing to aggregate', async () => {
    const empty = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-1' },
    });
    expect(empty.statusCode).toBe(400);
    expect(outboundJson).toBeUndefined();

    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-1', part_result_ids: ['part-1'] },
    });
    expect(response.statusCode).toBe(200);
    expect(payloadJson(response)).toMatchObject({
      data: { meta: { result_type: 'test_result' } },
    });
    expect(outboundJson).toEqual({
      test_id: 'test-1',
      part_result_ids: ['part-1'],
    });
    expect(ownership.holds('test', 'test-1')).toBe(true);
  });

  it.each([
    ['responses/resp-1', 'speaking.v2.response-get', 'question_result'],
    ['parts/part-1', 'speaking.v2.part-get', 'part_result'],
    ['tests/test-1', 'speaking.v2.test-get', 'test_result'],
  ])('reads %s back with a GET', async (path, operation, resultType) => {
    const response = await app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(payloadJson(response)).toMatchObject({
      data: { meta: { result_type: resultType } },
      meta: { operation },
    });
    expect(headerOf(outboundHeaders, 'x-aihub-user-id')).toBe(
      'local-development',
    );
    expect(response.payload).not.toContain('user_id');
  });

  it('answers a result the provider does not have with NOT_FOUND', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/responses/missing',
    });

    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND', retryable: false },
    });
  });

  it('delegates all grading routes to the Speaking v2 workflow', async () => {
    const workflow = app.get(SpeakingV2WorkflowEngine);
    const execute = jest.spyOn(workflow, 'execute');
    const multipart = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    const question = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });
    const part = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-1' },
    });
    const test = await app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-1', part_result_ids: ['part-1'] },
    });

    expect([question.statusCode, part.statusCode, test.statusCode]).toEqual([
      200, 200, 200,
    ]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ operation: 'speaking.v2.question-grading' }),
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ operation: 'speaking.v2.part-grading' }),
    );
    expect(execute).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ operation: 'speaking.v2.test-grading' }),
    );
    execute.mockRestore();
  });

  it('keeps the v1 Speaking routes registered next to v2', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': 'application/json' },
      payload: {},
    });

    // Wrong content type for a multipart route: the route exists and refuses.
    expect(response.statusCode).not.toBe(404);
  });
});
