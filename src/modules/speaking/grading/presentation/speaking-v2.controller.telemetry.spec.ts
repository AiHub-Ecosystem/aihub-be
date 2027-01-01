import {
  expectBoundedGradedStageAttributes,
  startInMemoryTraces,
} from '../../../../../test/support/observability/in-memory-traces';
import { speakingWavBytes } from '../../../../../test/support/speaking/audio-fixtures';
import {
  SpeakingV2Harness,
  multipartPayload,
  payloadJson,
} from '../../../../../test/support/speaking/speaking-v2.controller.spec-support';

describe('Speaking v2 stage spans', () => {
  const traces = startInMemoryTraces();
  const harness = new SpeakingV2Harness();

  beforeAll(async () => {
    await harness.init({ tracer: traces.tracer });
  });

  afterAll(async () => {
    await harness.close();
    await traces.shutdown();
  });

  beforeEach(() => {
    harness.reset();
    traces.reset();
  });

  it('shows multipart parsing and result ownership recording for question grading', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown', part_result_id: 'part-1' },
      speakingWavBytes(200),
    );
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/questions/grade',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    const spans = await traces.spans();
    const root = spans.find(
      (span) => span.name === 'POST /v2/ielts/speaking/questions/grade',
    );
    const prepare = spans.find((span) => span.name === 'graded.prepare_input');
    const resultHandling = spans.find(
      (span) => span.name === 'graded.result_handling',
    );
    expect(root).toBeDefined();
    expect(prepare).toBeDefined();
    expect(resultHandling).toBeDefined();

    const multipart = spans.find(
      (span) => span.name === 'graded.speaking.multipart_parse',
    );
    expect(multipart?.parentSpanContext?.spanId).toBe(
      prepare?.spanContext().spanId,
    );
    expect(multipart?.attributes).toMatchObject({
      'aihub.operation': 'speaking.v2.question-grading',
    });

    const record = spans.find(
      (span) =>
        span.name === 'graded.speaking.result_ownership' &&
        span.attributes['aihub.speaking_stage'] === 'record',
    );
    expect(record?.parentSpanContext?.spanId).toBe(
      resultHandling?.spanContext().spanId,
    );
    expect(record?.attributes).toMatchObject({
      'aihub.operation': 'speaking.v2.question-grading',
    });

    expectBoundedGradedStageAttributes(spans, root?.spanContext().traceId);
    const serialized = JSON.stringify(spans.map((span) => span.attributes));
    const body = payloadJson(response) as { readonly data: unknown };
    expect(serialized).not.toContain('speaking-secret');
    expect(serialized).not.toContain(JSON.stringify(body.data));
  });

  it('shows the ownership check and record stages for part aggregation', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/parts/grade',
      headers: { 'content-type': 'application/json' },
      payload: { part_result_id: 'part-telemetry', response_ids: ['resp-1'] },
    });

    expect(response.statusCode).toBe(200);
    const spans = await traces.spans();
    const prepare = spans.find((span) => span.name === 'graded.prepare_input');
    const resultHandling = spans.find(
      (span) => span.name === 'graded.result_handling',
    );
    const check = spans.find(
      (span) =>
        span.name === 'graded.speaking.result_ownership' &&
        span.attributes['aihub.speaking_stage'] === 'check',
    );
    const record = spans.find(
      (span) =>
        span.name === 'graded.speaking.result_ownership' &&
        span.attributes['aihub.speaking_stage'] === 'record',
    );

    expect(check?.parentSpanContext?.spanId).toBe(
      prepare?.spanContext().spanId,
    );
    expect(check?.attributes).toMatchObject({
      'aihub.operation': 'speaking.v2.part-grading',
    });
    expect(record?.parentSpanContext?.spanId).toBe(
      resultHandling?.spanContext().spanId,
    );
    expect(record?.attributes).toMatchObject({
      'aihub.operation': 'speaking.v2.part-grading',
    });
  });
});
