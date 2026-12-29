import {
  SPEAKING_MULTIPART_PARSER,
  type SpeakingMultipartParserPort,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import {
  type InFlightCeiling,
  SPEAKING_UPLOADS_IN_FLIGHT_MAX,
  SPEAKING_UPLOAD_CEILING,
} from '@/modules/speaking/grading/application/speaking-upload-ceiling';
import { aiSpeakingFixture } from '../../../../../test/support/fixtures/json-fixtures';
import { speakingWavBytes } from '../../../../../test/support/speaking/audio-fixtures';
import {
  SpeakingGradingHarness,
  expectError,
  multipartPayload,
  waitForAbort,
} from '../../../../../test/support/speaking/speaking-grading.controller.spec-support';

describe('Speaking grading HTTP flow', () => {
  const harness = new SpeakingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  async function gradeMultipart() {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );
    return harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });
  }

  it('maps an upload deadline cancellation through the envelope and releases its upload slot', async () => {
    const ceiling = harness.app.get<InFlightCeiling>(SPEAKING_UPLOAD_CEILING);
    const held = Array.from(
      { length: SPEAKING_UPLOADS_IN_FLIGHT_MAX - 1 },
      () => ceiling.enter(),
    );
    const parser = harness.app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const originalParse = parser.parse.bind(parser);
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());
    parser.parse = async (_request, signal) => waitForAbort(signal);

    try {
      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown' },
        speakingWavBytes(200),
      );
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
      const eighth = ceiling.enter();
      eighth();
    } finally {
      for (const leave of held) {
        leave();
      }
      parser.parse = originalParse;
      timeout.mockRestore();
    }
  });

  it('aborts upload work when the client disconnects', async () => {
    const parser = harness.app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const originalParse = parser.parse.bind(parser);
    parser.parse = async (source, signal) => {
      const pending = waitForAbort(signal);
      queueMicrotask(() => source.abort());
      return pending;
    };

    try {
      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown' },
        speakingWavBytes(200),
      );
      await expect(
        Promise.resolve(
          harness.app.inject({
            method: 'POST',
            url: '/v1/ielts/speaking/grading',
            headers: { 'content-type': request.contentType },
            payload: request.payload,
          }),
        ),
      ).rejects.toThrow('response destroyed before completion');
    } finally {
      parser.parse = originalParse;
    }
  });

  it('maps provider authentication failures without exposing provider detail', async () => {
    harness.providerResponse = {
      statusCode: 401,
      body: { detail: 'private provider credential detail' },
    };

    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    // The provider rejecting AIHUB's credential is AIHUB's fault, so the
    // customer sees the unavailable answer and may retry (#845).
    expect(response.statusCode).toBe(503);
    expectError(response, 'AI_SERVICE_UNAVAILABLE', { retryable: true });
    expect(response.payload).not.toContain(
      'private provider credential detail',
    );

    harness.providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it.each([400, 413, 500])(
    'maps provider HTTP %i to the shared service error',
    async (statusCode) => {
      harness.providerResponse = {
        statusCode,
        body: { detail: 'private provider failure detail' },
      };

      const response = await gradeMultipart();

      expect(response.statusCode).toBe(502);
      expectError(response, 'AI_SERVICE_ERROR', {
        retryable: statusCode >= 500,
      });
      expect(response.payload).not.toContain('private provider failure detail');

      harness.providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    },
  );

  it('maps a malformed provider success body to a contract violation', async () => {
    harness.providerResponse = {
      statusCode: 200,
      body: { status: 'success', data: { session_id: 'session-only' } },
    };

    const response = await gradeMultipart();

    expect(response.statusCode).toBe(502);
    expectError(response, 'AI_SERVICE_CONTRACT_VIOLATION');

    harness.providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it('answers audio the provider cannot read with a non-retryable 422, not a retryable 502', async () => {
    harness.providerResponse = {
      statusCode: 500,
      body: aiSpeakingFixture('grading-convert-audio.500.json'),
    };
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(422);
      expectError(response, 'AUDIO_UNREADABLE', { retryable: false });
      expect(response.payload).not.toContain('error_convert_audio');
      expect(response.payload).not.toContain('Grading pipeline');
    } finally {
      harness.providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    }
  });

  it('keeps a provider 500 without a known marker as a retryable AI service error', async () => {
    harness.providerResponse = {
      statusCode: 500,
      body: {
        detail: 'Grading pipeline failed: [error_database] write failed',
      },
    };
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(502);
      expectError(response, 'AI_SERVICE_ERROR', { retryable: true });
    } finally {
      harness.providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    }
  });
});
