import { Readable } from 'node:stream';

import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { aiSpeakingFixture } from '../../../../../test/support/fixtures/json-fixtures';
import {
  SpeakingGradingHarness,
  expectError,
  speakingTimeout,
} from '../../../../../test/support/speaking/speaking-grading.controller.spec-support';

describe('Speaking grading HTTP flow', () => {
  const harness = new SpeakingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('maps a JSON upload deadline that expires while parsing to 504', async () => {
    harness.outboundJson = undefined;
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: Readable.from([
          JSON.stringify({
            audio_url:
              'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
            part: 1,
            question_id: 'p1_hometown',
          }),
        ]),
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
      expect(harness.outboundJson).toBeUndefined();
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not expose the old unnamespaced JSON route alias', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(404);
    expectError(response, 'NOT_FOUND');
  });

  it('applies JSON defaults and does not accept a client user_id', async () => {
    harness.outboundJson = undefined;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(harness.outboundJson).toMatchObject({
      user_id: 'local-development',
      test_type: 'Practice',
      prompt_text: null,
      test_code: null,
      transcript: null,
    });

    const override = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
        user_id: 'attacker-user',
      },
    });

    expect(override.statusCode).toBe(400);
    expectError(override, 'INVALID_REQUEST');
  });

  it.each([
    {},
    {
      audio_url:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
      part: 1,
    },
    {
      audio_url: 'http://s3.wispace.app/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
    {
      audio_url: 'https://evil.example/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
    {
      audio_url: 'https://s3.wispace.app:8443/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
  ])('rejects invalid JSON audio request %#', async (payload) => {
    harness.outboundJson = undefined;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expectError(response, 'INVALID_REQUEST');
    expect(harness.outboundJson).toBeUndefined();
  });

  it('maps a malformed JSON provider success body to a contract violation', async () => {
    harness.providerResponse = {
      statusCode: 200,
      body: { status: 'success', data: { session_id: 'session-only' } },
    };

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(502);
    expectError(response, 'AI_SERVICE_CONTRACT_VIOLATION');

    harness.providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it.each([
    [400, 502, 'AI_SERVICE_ERROR', false],
    [429, 503, 'AI_SERVICE_THROTTLED', true],
    [500, 502, 'AI_SERVICE_ERROR', true],
  ] as const)(
    'maps JSON provider HTTP %i to the public error contract',
    async (providerStatus, publicStatus, errorCode, retryable) => {
      harness.providerResponse = {
        statusCode: providerStatus,
        body: { detail: 'private JSON provider failure detail' },
      };

      try {
        const response = await harness.app.inject({
          method: 'POST',
          url: '/v1/ielts/speaking/grading-json',
          headers: { 'content-type': 'application/json' },
          payload: {
            audio_url:
              'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
            part: 1,
            question_id: 'p1_hometown',
          },
        });

        expect(response.statusCode).toBe(publicStatus);
        expect(response.headers['cache-control']).toBe('no-store');
        expectError(response, errorCode, { retryable });
        expect(response.payload).not.toContain(
          'private JSON provider failure detail',
        );
      } finally {
        harness.providerResponse = {
          statusCode: 200,
          body: aiSpeakingFixture('grading.response.json'),
        };
      }
    },
  );

  it('maps a JSON downstream timeout to the public timeout contract', async () => {
    const client = harness.app.get(DownstreamHttpClient);
    const request = {
      audio_url:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
      part: 1,
      question_id: 'p1_hometown',
    };
    const timeout = jest
      .spyOn(client, 'request')
      .mockRejectedValueOnce(speakingTimeout());

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: request,
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
    } finally {
      timeout.mockRestore();
    }
  });

  it('maps a JSON client disconnect to the public timeout contract', async () => {
    harness.abortJsonRequest = true;

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: {
          audio_url:
            'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
          part: 1,
          question_id: 'p1_hometown',
        },
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
    } finally {
      harness.abortJsonRequest = false;
    }
  });
});
