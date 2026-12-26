import { SPEAKING_V2_MAX_RESULT_IDS } from '@/contracts/speaking/v2/requests';

import {
  SpeakingV2Harness,
  headerOf,
  multipartPayload,
  payloadJson,
} from '../../../../../test/support/speaking/speaking-v2.controller.spec-support';

/**
 * The provider graded, but AIHUB could not record who owns the result. A
 * failed outcome never bills, and the row still says the model ran.
 */
const UNOWNED_RESULT = {
  outcome: 'internal_error',
  httpStatus: 503,
  errorCode: 'DATABASE_UNAVAILABLE',
  modelCalled: true,
};
const UNOWNED_RESULT_RECORD: unknown = expect.objectContaining(UNOWNED_RESULT);

describe('Speaking v2 HTTP flow', () => {
  const harness = new SpeakingV2Harness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('grades again on a retry after a failed record: AIHUB keeps no replay for Speaking /v2', async () => {
    const send = () =>
      harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/speaking/parts/grade',
        headers: { 'content-type': 'application/json' },
        payload: { part_result_id: 'part-retry', response_ids: ['resp-1'] },
      });

    harness.ownership.failWrites = true;
    expect((await send()).statusCode).toBe(503);
    expect(harness.providerCalls).toBe(1);
    expect(harness.meteringFinalized).toEqual([UNOWNED_RESULT_RECORD]);
    expect(harness.ownership.holds('part', 'part-retry')).toBe(false);

    harness.ownership.failWrites = false;
    expect((await send()).statusCode).toBe(200);
    expect(harness.providerCalls).toBe(2);
    expect(harness.ownership.holds('part', 'part-retry')).toBe(true);
    expect(harness.meteringFinalized).toEqual([
      UNOWNED_RESULT_RECORD,
      expect.objectContaining({ outcome: 'success', httpStatus: 200 }),
    ]);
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
    'fails closed and records the model call unbilled when an aggregation at %s cannot be recorded (#945)',
    async (url, payload) => {
      harness.ownership.failWrites = true;
      const response = await harness.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(response.statusCode).toBe(503);
      expect(payloadJson(response)).toMatchObject({
        error: { code: 'DATABASE_UNAVAILABLE', retryable: true },
      });
      expect(harness.meteringFinalized).toEqual([UNOWNED_RESULT_RECORD]);
    },
  );

  describe('the identifier maximum (#2420)', () => {
    const ids = (kind: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${kind}-max-${index}`);
    const send = (url: string, payload: object) =>
      harness.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });

    it.each([
      ['parts', { part_result_id: 'part-max' }, ['response']],
      ['tests', { test_id: 'test-max' }, ['response']],
      ['tests', { test_id: 'test-max' }, ['part']],
      ['tests', { test_id: 'test-max' }, ['response', 'part']],
    ] as const)(
      'accepts it on /%s/grade and refuses one more before any lookup: %j %j',
      async (route, base, kinds) => {
        const url = `/v2/ielts/speaking/${route}/grade`;
        const findOwnedIds = jest.spyOn(harness.ownership, 'findOwnedIds');
        const field = { response: 'response_ids', part: 'part_result_ids' };
        const body = (count: number) => ({
          ...base,
          ...Object.fromEntries(
            kinds.map((kind) => [field[kind], ids(kind, count)]),
          ),
        });
        for (const kind of kinds)
          for (const id of ids(kind, SPEAKING_V2_MAX_RESULT_IDS))
            harness.ownership.seed(kind, id);

        const refused = await send(url, body(SPEAKING_V2_MAX_RESULT_IDS + 1));
        expect(refused.statusCode).toBe(400);
        expect(payloadJson(refused)).toMatchObject({
          error: { code: 'INVALID_REQUEST', retryable: false },
        });
        expect(findOwnedIds).not.toHaveBeenCalled();
        expect(harness.providerCalls).toBe(0);

        const accepted = await send(url, body(SPEAKING_V2_MAX_RESULT_IDS));
        expect(accepted.statusCode).toBe(200);
        expect(findOwnedIds).toHaveBeenCalledTimes(kinds.length);
        expect(harness.providerCalls).toBe(1);
        findOwnedIds.mockRestore();
      },
    );
  });

  it('fails closed with retryable DATABASE_UNAVAILABLE when a successful grade cannot be recorded', async () => {
    harness.ownership.failWrites = true;
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });
    expect(response.statusCode).toBe(503);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'DATABASE_UNAVAILABLE', retryable: true },
    });
    expect(harness.meteringFinalized).toEqual([
      expect.objectContaining({
        ...UNOWNED_RESULT,
        operation: 'speaking.v2.question-grading',
        // What the provider reported in the captured question response.
        usage: { inputTokens: 13616, outputTokens: 1697, totalTokens: 15313 },
      }),
    ]);
  });

  it.each([
    ['responses/unowned', 'response'],
    ['parts/unowned-part', 'part'],
    ['tests/unowned-test', 'test'],
  ])('does not forward an unowned GET identifier: %s', async (path) => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
    });
    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(harness.outboundHeaders).toBeUndefined();
  });

  it('checks every Test aggregation ID before forwarding', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: {
        test_id: 'test-2',
        part_result_ids: ['part-1', 'unowned-part'],
      },
    });
    expect(response.statusCode).toBe(404);
    expect(harness.outboundJson).toBeUndefined();
  });

  describe.each([
    {
      operation: 'speaking.v2.part-grading',
      url: '/v2/ielts/speaking/parts/grade',
      kind: 'part' as const,
      idField: 'part_result_id',
      payload: { part_result_id: 'part-bound', response_ids: ['resp-1'] },
      unowned: { part_result_id: 'part-bound', response_ids: ['unowned'] },
    },
    {
      operation: 'speaking.v2.test-grading',
      url: '/v2/ielts/speaking/tests/grade',
      kind: 'test' as const,
      idField: 'test_id',
      payload: { test_id: 'test-bound', part_result_ids: ['part-1'] },
      unowned: { test_id: 'test-bound', part_result_ids: ['unowned'] },
    },
  ])(
    'binds a $operation result to the requested $idField',
    ({ url, kind, idField, payload, unowned }) => {
      const requestedId = `${kind}-bound`;
      const send = (body: Record<string, unknown>) =>
        harness.app.inject({
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json' },
          payload: body,
        });

      it('returns, records and meters a matching result', async () => {
        const response = await send(payload);

        expect(response.statusCode).toBe(200);
        expect(payloadJson(response)).toMatchObject({
          data: { meta: { [idField]: requestedId } },
        });
        expect(harness.ownership.holds(kind, requestedId)).toBe(true);
        expect(harness.meteringFinalized).toHaveLength(1);
      });

      it('refuses a result for another resource and records no ownership', async () => {
        harness.aggregationIdOverride = 'other-organization-result';
        const record = jest.spyOn(harness.ownership, 'record');

        const response = await send(payload);

        expect(response.statusCode).toBe(502);
        expect(payloadJson(response)).toMatchObject({
          error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
        });
        expect(response.payload).not.toContain('other-organization-result');
        expect(response.payload).not.toContain('overall_feedback');
        expect(harness.providerCalls).toBe(1);
        expect(record).not.toHaveBeenCalled();
        record.mockRestore();
      });

      it('refuses an unowned input before asking the provider', async () => {
        const response = await send(unowned);

        expect(response.statusCode).toBe(404);
        expect(payloadJson(response)).toMatchObject({
          error: { code: 'NOT_FOUND' },
        });
        expect(harness.providerCalls).toBe(0);
        expect(harness.ownership.holds(kind, requestedId)).toBe(false);
      });
    },
  );

  it('aggregates a Test, and refuses one that names nothing to aggregate', async () => {
    const empty = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-1' },
    });
    expect(empty.statusCode).toBe(400);
    expect(harness.outboundJson).toBeUndefined();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/tests/grade',
      headers: { 'content-type': 'application/json' },
      payload: { test_id: 'test-1', part_result_ids: ['part-1'] },
    });
    expect(response.statusCode).toBe(200);
    expect(payloadJson(response)).toMatchObject({
      data: { meta: { result_type: 'test_result' } },
    });
    expect(harness.outboundJson).toEqual({
      test_id: 'test-1',
      part_result_ids: ['part-1'],
    });
    expect(harness.ownership.holds('test', 'test-1')).toBe(true);
  });

  it.each([
    ['responses/resp-1', 'speaking.v2.response-get', 'question_result'],
    ['parts/part-1', 'speaking.v2.part-get', 'part_result'],
    ['tests/test-1', 'speaking.v2.test-get', 'test_result'],
  ])('reads %s back with a GET', async (path, operation, resultType) => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(payloadJson(response)).toMatchObject({
      data: { meta: { result_type: resultType } },
      meta: { operation },
    });
    expect(headerOf(harness.outboundHeaders, 'x-aihub-user-id')).toBe(
      'local-development',
    );
    expect(response.payload).not.toContain('user_id');
  });
});
