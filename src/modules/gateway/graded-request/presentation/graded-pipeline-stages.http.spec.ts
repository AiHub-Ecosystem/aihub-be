import { isRecord } from '@/common/is-record';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import {
  SPEAKING_MULTIPART_PARSER,
  type SpeakingMultipartParserPort,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import {
  GradedRequestChainHarness,
  fixture,
  task1Request,
} from '../../../../../test/support/gateway/graded-request-chain.spec-support';
import {
  expectBoundedGradedStageAttributes,
  startInMemoryTraces,
} from '../../../../../test/support/observability/in-memory-traces';

const SHARED_STAGES = [
  'graded.admission',
  'graded.prepare_input',
  'graded.dispatch',
  'graded.result_handling',
  'graded.metering',
  'graded.completion',
];

describe('graded pipeline stage spans', () => {
  const traces = startInMemoryTraces();
  const harness = new GradedRequestChainHarness();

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

  it('exposes bounded shared stages under the writing task 1 request span', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': 'stage-tracing-task1' },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    });

    expect(response.statusCode).toBe(200);
    const spans = await traces.spans();
    const root = spans.find(
      (span) => span.name === 'POST /v1/ielts/writing/task1/grade',
    );
    expect(root).toBeDefined();
    const rootId = root?.spanContext().spanId;
    const traceId = root?.spanContext().traceId;

    for (const name of SHARED_STAGES) {
      const stage = spans.find(
        (span) =>
          span.name === name && span.parentSpanContext?.spanId === rootId,
      );
      expect(stage?.name).toBe(name);
      expect(stage?.spanContext().traceId).toBe(traceId);
      expect(stage?.startTime[0]).toBeLessThanOrEqual(stage?.endTime[0] ?? 0);
    }

    const gradedSpans = spans.filter((span) => span.name.startsWith('graded.'));
    expect(gradedSpans.length).toBeGreaterThanOrEqual(SHARED_STAGES.length);
    expectBoundedGradedStageAttributes(spans, traceId);

    const serialized = JSON.stringify(spans.map((span) => span.attributes));
    expect(serialized).not.toContain(task1Request.essay);
    expect(serialized).not.toContain('writing-token');
    expect(serialized).not.toContain(
      JSON.stringify(response.json<{ readonly data: unknown }>().data),
    );
  });

  it('exposes writing practice snapshot stages on a session exercise request', async () => {
    const provider = fixture('micro-session-v3-gap-filling.response.json');
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({
        method: 'POST',
        path: '/v3/create-micro-exercise',
        body: (body: string) => {
          const input: unknown = JSON.parse(body);
          return (
            isRecord(input) &&
            input['session_id'] !== '11111111-1111-4111-8111-111111111111' &&
            input['exercise_index'] === 2
          );
        },
      })
      .reply(200, provider);

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/practice-sessions/11111111-1111-4111-8111-111111111111/micro-exercises',
      headers: { 'idempotency-key': 'stage-tracing-practice' },
      payload: {
        exercise_index: 2,
        topic: 'Environment',
        writing_task: 2,
        criterion: 'coherence_cohesion',
        error_code: 'CC03',
      },
    });

    expect(response.statusCode).toBe(200);
    const spans = await traces.spans();
    const root = spans.find(
      (span) =>
        span.name ===
        'POST /v2/ielts/writing/practice-sessions/:session_id/micro-exercises',
    );
    const dispatch = spans.find((span) => span.name === 'graded.dispatch');
    expect(root).toBeDefined();
    expect(dispatch).toBeDefined();

    const hooks = spans
      .filter((span) => span.name === 'graded.writing.practice_snapshot')
      .map((span) => span.attributes['aihub.writing_hook']);
    expect(hooks).toEqual(
      expect.arrayContaining(['before_result_stored', 'completion_write']),
    );
    for (const span of spans.filter(
      (span) => span.name === 'graded.writing.practice_snapshot',
    )) {
      expect(span.parentSpanContext?.spanId).toBe(
        dispatch?.spanContext().spanId,
      );
      expect(span.spanContext().traceId).toBe(root?.spanContext().traceId);
    }
  });

  it.each([
    ['an exhausted monthly quota', 10, 'quota', 429],
    ['a zero Production quota', 0, 'production_access', 403],
  ] as const)(
    'refuses Speaking question grading at %s before reading multipart input',
    async (_label, monthlyRequestQuota, refusal, statusCode) => {
      harness.authenticatedApiKey = {
        organizationId: 'org_quota',
        apiKeyId: 'ak_quota',
        environment: 'production',
        scopes: ['speaking.grade'],
        rateLimitRpm: 60,
        maxConcurrent: 2,
        monthlyRequestQuota,
        hardStopOnQuota: true,
        allowedEnvironments: ['production'],
      };
      const admission = harness.app.get<GradedAdmissionPort>(GRADED_ADMISSION);
      const consume = jest.spyOn(admission, 'consume');
      if (refusal === 'quota') {
        consume.mockResolvedValue({
          stage: 'quota',
          quota: monthlyRequestQuota,
        });
      }
      const parser = harness.app.get<SpeakingMultipartParserPort>(
        SPEAKING_MULTIPART_PARSER,
      );
      const parseQuestion = jest.spyOn(parser, 'parseQuestionV2');

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/speaking/questions/grade',
        headers: {
          host: 'api.test',
          'x-api-key': 'test-production-key',
          'x-user-identity': 'student_quota',
          'content-type': 'multipart/form-data; boundary=quota-boundary',
        },
        payload: '--quota-boundary--\r\n',
      });

      expect(response.statusCode).toBe(statusCode);
      expect(parseQuestion).not.toHaveBeenCalled();
    },
  );
});
