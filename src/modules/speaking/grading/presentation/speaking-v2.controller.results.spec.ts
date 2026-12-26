import { SpeakingV2WorkflowEngine } from '@/modules/speaking/grading/application/speaking-v2-workflow-engine';
import {
  SpeakingV2Harness,
  multipartPayload,
  payloadJson,
} from '../../../../../test/support/speaking/speaking-v2.controller.spec-support';

describe('Speaking v2 HTTP flow', () => {
  const harness = new SpeakingV2Harness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('answers a result the provider does not have with NOT_FOUND', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/responses/missing',
    });

    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND', retryable: false },
    });
  });

  // #2173: a stored result is bound to the ID the caller asked for and AIHUB
  // authorized. Schema validation alone accepts a result for another ID.
  describe.each([
    {
      operation: 'speaking.v2.response-get',
      path: 'responses',
      kind: 'response' as const,
      ownedId: 'resp-1',
      idField: 'response_id',
    },
    {
      operation: 'speaking.v2.part-get',
      path: 'parts',
      kind: 'part' as const,
      ownedId: 'part-1',
      idField: 'part_result_id',
    },
    {
      operation: 'speaking.v2.test-get',
      path: 'tests',
      kind: 'test' as const,
      ownedId: 'test-1',
      idField: 'test_id',
    },
  ])(
    'binds a $operation result to the requested $idField',
    ({ operation, path, kind, ownedId, idField }) => {
      const read = (id: string) =>
        harness.app.inject({
          method: 'GET',
          url: `/v2/ielts/speaking/${path}/${id}`,
        });

      it('returns and meters a matching result unchanged', async () => {
        const response = await read(ownedId);

        expect(response.statusCode).toBe(200);
        expect(payloadJson(response)).toMatchObject({
          data: { meta: { [idField]: ownedId } },
          meta: { operation },
        });
        expect(harness.providerCalls).toBe(1);
        expect(harness.meteringFinalized).toEqual([
          expect.objectContaining({
            operation,
            outcome: 'success',
            httpStatus: 200,
          }),
        ]);
      });

      it('refuses a result for another resource and records no ownership', async () => {
        harness.resultIdOverride = 'other-organization-result';
        const record = jest.spyOn(harness.ownership, 'record');

        const response = await read(ownedId);

        expect(response.statusCode).toBe(502);
        expect(payloadJson(response)).toMatchObject({
          error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
        });
        expect(response.payload).not.toContain('other-organization-result');
        expect(response.payload).not.toContain('overall_feedback');
        expect(harness.providerCalls).toBe(1);
        expect(record).not.toHaveBeenCalled();
        const held = harness.ownership.holds(kind, 'other-organization-result');
        expect(held).toBe(false);
        expect(harness.meteringFinalized).toEqual([
          expect.objectContaining({
            operation,
            outcome: 'downstream_error',
            httpStatus: 502,
            errorCode: 'AI_SERVICE_CONTRACT_VIOLATION',
          }),
        ]);
        record.mockRestore();
      });

      it('refuses an unowned ID before asking the provider', async () => {
        const response = await read('unowned');

        expect(response.statusCode).toBe(404);
        expect(payloadJson(response)).toMatchObject({
          error: { code: 'NOT_FOUND' },
        });
        expect(harness.providerCalls).toBe(0);
      });
    },
  );

  it('delegates all grading routes to the Speaking v2 workflow', async () => {
    const workflow = harness.app.get(SpeakingV2WorkflowEngine);
    const execute = jest.spyOn(workflow, 'execute');
    const multipart = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    const question = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });
    const part = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-1' },
    });
    const test = await harness.app.inject({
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
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': 'application/json' },
      payload: {},
    });

    // Wrong content type for a multipart route: the route exists and refuses.
    expect(response.statusCode).not.toBe(404);
  });
});
