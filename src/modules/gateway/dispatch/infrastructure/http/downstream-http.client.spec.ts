import { MockAgent } from 'undici/index.js';

import type { AppError } from '@/common/errors/app-error';
import { resolvePathParameters } from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import {
  DownstreamHttpClient,
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
} from './downstream-http.client';

describe('DownstreamHttpClient', () => {
  let mockAgent: MockAgent;

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
  });

  afterEach(async () => {
    await mockAgent.close();
  });
  it('uses the trusted base URL, bearer token, request metadata, and JSON body', async () => {
    const responseBody = { data: { data: { overall_band: 6 } } };
    const mock = mockAgent.get('https://ai-writing.test');
    mock
      .intercept({
        method: 'POST',
        path: '/grading-feedback-task1',
        body: JSON.stringify({ topic: 'Bar Chart', essay: 'An essay.' }),
        headers: {
          authorization: 'Bearer writing-token',
          'x-request-id': 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
          'x-request-deadline': '9873',
        },
      })
      .reply(200, responseBody);

    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const response = await client.request(
      {
        method: 'POST',
        path: '/grading-feedback-task1',
        body: { topic: 'Bar Chart', essay: 'An essay.' },
        contentType: 'application/json',
      },
      {
        authorization: 'Bearer writing-token',
        requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
        deadlineMs: 9873,
        signal: AbortSignal.timeout(1_000),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(responseBody);
  });

  it('maps a connect timeout to 503 and marks it as a safe pre-send retry', async () => {
    const connectTimeout = Object.assign(new Error('connect timeout'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/grade' })
      .replyWithError(connectTimeout);
    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );

    const error = await client
      .request(
        { method: 'POST', path: '/grade', body: {} },
        {
          requestId: 'req_connect_timeout',
          deadlineMs: 1_000,
          signal: AbortSignal.timeout(1_000),
        },
      )
      .catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(isDefinitelyNotDispatched(error)).toBe(true);
    expect(isRetryablePreSendConnectionFailure(error)).toBe(true);
  });

  it('forwards trusted identity headers beside configured credentials', async () => {
    const responseBody = { ok: true };
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        body: JSON.stringify({ user_id: 'student-1' }),
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
          'x-request-id': 'req_speaking_identity',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, responseBody);

    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
      { 'ai-speaking': { 'x-secret-key': 'configured-secret' } },
    );
    const response = await client.request(
      {
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
        },
        body: { user_id: 'student-1' },
      },
      {
        downstream: 'ai-speaking',
        requestId: 'req_speaking_identity',
        deadlineMs: 5000,
        signal: AbortSignal.timeout(1000),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(responseBody);
  });

  it('keeps the configured credential when an adapter supplies a header with its name', async () => {
    const responseBody = { ok: true };
    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
      { 'ai-speaking': { 'x-secret-key': 'configured-secret' } },
    );

    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        body: JSON.stringify({ user_id: 'student-1' }),
        headers: {
          'x-secret-key': 'configured-secret',
          'x-request-id': 'req_credential_precedence',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, responseBody);

    await expect(
      client.request(
        {
          method: 'POST',
          path: '/api/v1/speaking/grading-json',
          // The adapter is not trusted with the per-service credential: this
          // value must not reach the wire (#1866).
          headers: {
            'x-secret-key': 'adapter-supplied-secret',
          } as never,
          body: { user_id: 'student-1' },
        },
        {
          downstream: 'ai-speaking',
          requestId: 'req_credential_precedence',
          deadlineMs: 5000,
          signal: AbortSignal.timeout(1000),
        },
      ),
    ).resolves.toMatchObject({ status: 200 });
  });
  it('sends a bodyless retrieval to its templated path with trusted identity', async () => {
    const path = resolvePathParameters(
      '/api/v2/speaking/responses/{response_id}',
      { response_id: 'opaque/id' },
    );
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'GET',
        path: '/api/v2/speaking/responses/opaque%2Fid',
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
          'x-request-id': 'req_speaking_retrieval',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, { result: true });

    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
    );
    const response = await client.request(
      {
        method: 'GET',
        path,
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
        },
      },
      {
        downstream: 'ai-speaking',
        requestId: 'req_speaking_retrieval',
        deadlineMs: 5000,
        signal: AbortSignal.timeout(1000),
      },
    );

    expect(path).toBe('/api/v2/speaking/responses/opaque%2Fid');
    expect(response).toMatchObject({ status: 200, body: { result: true } });
  });

  it('rejects an absolute or protocol-relative adapter path', async () => {
    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );

    await expect(
      client.request(
        { method: 'POST', path: '//evil.test/steal', body: {} },
        {
          authorization: 'Bearer writing-token',
          requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
          deadlineMs: 1000,
          signal: AbortSignal.timeout(1000),
        },
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    } satisfies Partial<AppError>);
  });
});
