import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { isRecord } from '@/common/is-record';
import { SPEAKING_AUDIO_MAX_BYTES } from '@/modules/speaking/audio/domain/speaking-audio-asset';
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
  responseBody,
  speakingResponse,
} from '../../../../../test/support/speaking/speaking-grading.controller.spec-support';

describe('Speaking grading HTTP flow', () => {
  const harness = new SpeakingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('preserves a null fluency_metrics group from the provider', async () => {
    const providerBody = aiSpeakingFixture('grading.response.json');
    if (!isRecord(providerBody['data'])) {
      throw new Error('Fixture data must be an object');
    }
    harness.providerResponse = {
      statusCode: 200,
      body: {
        ...providerBody,
        data: { ...providerBody['data'], fluency_metrics: null },
      },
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

    expect(response.statusCode).toBe(200);
    expect(speakingResponse(response).data.fluency_metrics).toBeNull();

    harness.providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it('rejects an unsupported test_type at the public boundary', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        test_type: 'Exam',
      },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects a request that tries to override the verified downstream user', async () => {
    const request = multipartPayload(
      {
        user_id: 'attacker-user',
        part: '1',
        question_id: 'p1_hometown',
      },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('names the refused field back to an authenticated caller', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        part_result_id: 'v2-only',
      },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(responseBody(response)).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        details: { '/part_result_id': 'Unexpected property' },
      },
    });
    expect(response.payload).not.toContain('multipart:');
  });

  it('rejects missing required grading metadata before downstream dispatch', async () => {
    const request = multipartPayload(
      { question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects unsupported audio formats at the public boundary', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
      { filename: 'answer.txt', contentType: 'text/plain' },
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects a declared body beyond the 26 MB operation limit', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: {
        'content-type': request.contentType,
        'content-length': String(
          OPERATION_CATALOG['speaking.grading'].maxBodyBytes + 1,
        ),
      },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(413);
    expectError(response, 'PAYLOAD_TOO_LARGE');
  });

  it('rejects an uploaded audio file beyond the 25 MB audio limit', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(SPEAKING_AUDIO_MAX_BYTES + 1),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(413);
    expectError(response, 'PAYLOAD_TOO_LARGE');
  });

  it('accepts a full-size 25 MB audio file within the 26 MB wire ceiling', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(SPEAKING_AUDIO_MAX_BYTES),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
  });

  it('accepts multipart audio above the global JSON body ceiling', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(2 * 1024 * 1024),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
  });

  it('refuses a multipart grading over the per-process ceiling before reading its audio', async () => {
    const ceiling = harness.app.get<InFlightCeiling>(SPEAKING_UPLOAD_CEILING);
    const parser = harness.app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const parse = jest.spyOn(parser, 'parse');
    const held = Array.from({ length: SPEAKING_UPLOADS_IN_FLIGHT_MAX }, () =>
      ceiling.enter(),
    );
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );
    harness.outboundBody = undefined;

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(429);
      expectError(response, 'CONCURRENCY_LIMIT', {
        retryable: true,
        // The hint is spread over [1 s, 2 s) (#1352).
        retry_after_ms: expect.closeTo(1_499.5, -3) as number,
      });
      expect(parse).not.toHaveBeenCalled();
      expect(harness.outboundBody).toBeUndefined();
    } finally {
      for (const leave of held) {
        leave();
      }
      parse.mockRestore();
    }

    const retried = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });
    expect(retried.statusCode).toBe(200);
  });
});
