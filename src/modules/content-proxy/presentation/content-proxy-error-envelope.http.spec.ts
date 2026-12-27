import { Logger } from '@nestjs/common';
import { Response } from 'undici/index.js';

import {
  ContentProxyAuthHarness,
  KEYS,
} from '../../../../test/support/content-proxy/content-proxy-authentication.http.spec-support';

const FAILURE_MESSAGE = 'Practice content request could not be completed';
const INTERNAL_DETAILS =
  /legacy backend|legacy_backend|backend\.example\.invalid|WritingTemplate|SpeakingLibrary|SpeakingLibraryResponse|ListeningTests|ReadingTests|TestDetail|WritingTask1TemplatesResponse|WritingTask2TemplatesResponse|2097152|503/i;

describe('Practice Content error envelopes', () => {
  const harness = new ContentProxyAuthHarness();

  beforeAll(() => harness.init());
  afterAll(() => harness.close());
  beforeEach(() => harness.reset());

  it.each([
    {
      name: 'upstream status',
      route: '/v2/ielts/reading/tests',
      response: () => new Response('raw-upstream-marker', { status: 503 }),
      status: 503,
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
      diagnostic: 'content_proxy:legacy_backend:upstream_status:503',
    },
    {
      name: 'invalid upstream JSON',
      route: '/v2/ielts/speaking/library',
      response: () => new Response('<html>raw-upstream-marker</html>'),
      status: 502,
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      diagnostic: 'content_proxy:legacy_backend:invalid_json:SpeakingLibrary',
    },
    {
      name: 'malformed upstream resource',
      route: '/v2/ielts/writing/task1/templates',
      response: () => new Response('{"unexpected":true}'),
      status: 502,
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:malformed_resource:WritingTemplate',
    },
    {
      name: 'invalid constructed resource',
      route: '/v2/ielts/writing/task1/templates',
      response: () =>
        new Response(
          JSON.stringify([
            {
              id: 1,
              question: 'Question',
              typeName: 'Type',
              sourceName: 'Source',
              imageAnalysisStatus: false,
              topic: 7,
            },
          ]),
        ),
      status: 502,
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:constructed_resource_invalid:WritingTask1TemplatesResponse',
    },
    {
      name: 'oversized upstream response',
      route: '/v2/ielts/writing/task1/templates',
      response: () =>
        new Response('raw-upstream-marker', {
          headers: { 'content-length': String(2 * 1024 * 1024 + 1) },
        }),
      status: 502,
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      diagnostic:
        'content_proxy:legacy_backend:response_exceeded_limit:2097152',
    },
  ])(
    'returns a fixed envelope and logs vetted details for $name',
    async ({
      route,
      response: upstreamResponse,
      status,
      code,
      retryable,
      diagnostic,
    }) => {
      const warning = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      try {
        harness.production.setUpstreamResponse(upstreamResponse);
        const result = await harness.production.request(route, KEYS.writing);
        const error = result.json<{
          error: {
            code: string;
            message: string;
            retryable: boolean;
            request_id: string;
          };
        }>().error;

        expect(result.statusCode).toBe(status);
        expect(error).toMatchObject({
          code,
          message: FAILURE_MESSAGE,
          retryable,
        });
        expect(error.request_id).toMatch(/^req_/);
        expect(result.body.replace(error.request_id, '')).not.toMatch(
          INTERNAL_DETAILS,
        );
        expect(warning).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'content_proxy_failure',
            diagnostic,
          }),
        );
        expect(JSON.stringify(warning.mock.calls)).not.toContain(
          'raw-upstream-marker',
        );
      } finally {
        warning.mockRestore();
      }
    },
  );
});
