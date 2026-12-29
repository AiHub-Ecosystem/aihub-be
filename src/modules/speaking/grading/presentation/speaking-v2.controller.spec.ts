import {
  speakingMp3Bytes,
  speakingWavBytes,
} from '../../../../../test/support/speaking/audio-fixtures';
import { currentSpeakingV2Fixture } from '../../../../../test/support/speaking/speaking-v2-fixtures';
import {
  LOCAL_OWNER,
  SpeakingV2Harness,
  headerOf,
  multipartPayload,
  payloadJson,
} from '../../../../../test/support/speaking/speaking-v2.controller.spec-support';

describe('Speaking v2 HTTP flow', () => {
  const harness = new SpeakingV2Harness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('grades a question: public test_type out, identity in headers, no user_id, no private fields back', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        test_type: 'full_test',
        part_result_id: 'part-1',
      },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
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
    expect(harness.outboundForm?.get('part')).toBe('1');
    expect(harness.outboundForm?.get('question_id')).toBe('p1_hometown');
    expect(harness.outboundForm?.get('test_type')).toBe('Full-test');
    expect(harness.outboundForm?.get('part_result_id')).toBe('part-1');
    expect(harness.ownership.holds('response', '[redacted]')).toBe(true);
    expect(harness.outboundForm?.get('user_id')).toBeNull();
    expect(headerOf(harness.outboundHeaders, 'x-aihub-user-id')).toBe(
      'local-development',
    );
    expect(
      headerOf(harness.outboundHeaders, 'x-aihub-organization-id'),
    ).toEqual(expect.any(String));
    expect(
      headerOf(harness.outboundHeaders, 'x-aihub-user-identity-mode'),
    ).toEqual(expect.any(String));
    for (const hidden of ['user_id', 'codebook', 'pronunciation_detail']) {
      expect(response.payload).not.toContain(hidden);
    }
    expect(response.payload).not.toContain('speaking-secret');
  });

  it('requires the identity issued at question grading to read the stored result', async () => {
    const resultId = '[redacted]';
    harness.provider(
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
      speakingWavBytes(200),
    );
    const grade = await harness.app.inject({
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
    expect(identity).toMatch(/^guest_/);
    expect(headerOf(harness.outboundHeaders, 'x-aihub-user-id')).toBe(identity);

    const url = `/v2/ielts/speaking/responses/${encodeURIComponent(resultId)}`;
    const missing = await harness.app.inject({ method: 'GET', url, headers });
    expect(missing.statusCode).toBe(401);
    const foreign = await harness.app.inject({
      method: 'GET',
      url,
      headers: { ...headers, 'x-user-identity': 'someone-else' },
    });
    expect(foreign.statusCode).toBe(404);
    const owner = await harness.app.inject({
      method: 'GET',
      url,
      headers: { ...headers, 'x-user-identity': identity },
    });
    expect(owner.statusCode).toBe(200);
    expect(headerOf(harness.outboundHeaders, 'x-aihub-user-id')).toBe(identity);
  });

  it.each([
    ['malformed bytes', Buffer.alloc(200, 1), {}],
    ['bytes from a different audio format', speakingMp3Bytes(200), {}],
    ['a v1-only field', speakingWavBytes(200), { transcript: 'text' }],
    [
      'the v1 test_type spelling',
      speakingWavBytes(200),
      { test_type: 'Practice' },
    ],
    ['a user_id field', speakingWavBytes(200), { user_id: 'someone-else' }],
  ])(
    'refuses a question grade with %s before downstream dispatch',
    async (_label, audio, extra) => {
      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown', ...extra },
        audio,
      );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/speaking/questions/grade',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(400);
      expect(payloadJson(response)).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(harness.outboundForm).toBeUndefined();
    },
  );

  it('aggregates a Part and converts test_type for the provider', async () => {
    const response = await harness.app.inject({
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
    expect(harness.outboundJson).toEqual({
      part_result_id: 'part-1',
      test_type: 'Practice',
    });
  });

  it('checks aggregation IDs before dispatch and records the claimed identifiers on success', async () => {
    const denied = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-2', response_ids: ['unowned'] },
    });
    expect(denied.statusCode).toBe(404);
    expect(payloadJson(denied)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(harness.outboundJson).toBeUndefined();

    const allowed = await harness.app.inject({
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
    expect(harness.ownership.holds('part', 'part-2')).toBe(true);
    expect(harness.ownership.holds('test', 'test-2')).toBe(true);
  });

  it.each([
    ['another Organization', { ...LOCAL_OWNER, organizationId: 'other-org' }],
    ['another End-User', { ...LOCAL_OWNER, endUserId: 'other-user' }],
    [
      'another environment',
      { ...LOCAL_OWNER, environment: 'sandbox' as const },
    ],
  ])('treats an id recorded for %s as not found', async (_label, other) => {
    harness.ownership.seed('response', 'foreign-resp', other);
    harness.ownership.seed('part', 'foreign-part', other);
    harness.ownership.seed('test', 'foreign-test', other);

    for (const path of [
      'responses/foreign-resp',
      'parts/foreign-part',
      'tests/foreign-test',
    ]) {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/v2/ielts/speaking/${path}`,
      });
      expect(response.statusCode).toBe(404);
    }
    const aggregation = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-9', part_result_ids: ['foreign-part'] },
    });
    expect(aggregation.statusCode).toBe(404);
    expect(harness.outboundHeaders).toBeUndefined();
    expect(harness.outboundJson).toBeUndefined();
  });
});
