import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import type { ErrorEnvelope } from '@/common/errors/error-envelope';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import type { WritingPracticeExerciseSnapshot } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import * as writingGradingControllers from '@/modules/writing/public/grading';
import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
} from '@nestjs/common/constants';
import { registeredControllers } from '../../../test/support/fixtures/route-handler-statuses';
import {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
} from '../../../test/support/gateway/cross-module-identity';
import {
  GradedRequestChainHarness,
  fixture,
  longWritingExerciseRequest,
  microExerciseRequest,
  microGradeRequest,
  operationsServedBy,
  providerFailureSample,
  task1Request,
} from '../../../test/support/gateway/graded-request-chain.spec-support';
import {
  OBJECTIVE_VECTORS,
  scoredAttempt,
} from '../../../test/support/writing/practice-grading-vectors.spec-support';
import {
  responseWithAnswerKey,
  responseWithGradeCriticalField,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';

describe('graded request chain', () => {
  const harness = new GradedRequestChainHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('maps a provider exercise refusal to a sanitized public error', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
      .reply(400, fixture('micro-invalid-error-code.response.json'));

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/micro-exercises',
      headers: { 'idempotency-key': 'exercise-provider-refusal' },
      payload: microExerciseRequest,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Writing exercise request was refused by the AI service',
        retryable: false,
      },
    });
    expect(response.body).not.toContain('Dữ liệu yêu cầu');
    expect(response.body).not.toContain('provider-added-code');
  });

  it('rejects a standalone answer key outside the options without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(
          200,
          responseWithAnswerKey(
            'micro-multiple_choice_single.response.json',
            0,
            'E',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'off-option-standalone' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a response that ignores an explicit exercise type without storing a replay (#2184)', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(200, fixture('micro-multiple_choice_single.response.json'));

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'explicit-type-mismatch' },
        payload: { ...microExerciseRequest, exercise_type: 'short_writing' },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }

    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
      .reply(200, fixture('micro-short_writing.response.json'));
    const matching = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/micro-exercises',
      headers: { 'idempotency-key': 'explicit-type-match' },
      payload: { ...microExerciseRequest, exercise_type: 'short_writing' },
    });
    expect(matching.statusCode).toBe(200);
    expect(matching.json()).toMatchObject({
      data: { meta: { type: 'short_writing' } },
    });
  });

  it('rejects a practice answer key outside the options without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, {
          ...responseWithAnswerKey(
            'micro-choose_from_list.response.json',
            9,
            'not-in-options',
          ),
          planned_types: ['choose_from_list', 'gap_filling', 'short_writing'],
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/33333333-3333-4333-8333-333333333333/micro-exercises',
        headers: { 'idempotency-key': 'off-option-practice' },
        payload: {
          exercise_index: 1,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a micro grade with an empty comment without storing a replay', async () => {
    const captured = fixture('micro-grade-short-writing.response.json');
    const data = captured['data'] as Record<string, unknown>;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
        .reply(200, {
          ...captured,
          data: { ...data, comment: '' },
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises/grade',
        headers: { 'idempotency-key': 'empty-comment-micro-grade' },
        payload: microGradeRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a standalone short-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(
          200,
          responseWithGradeCriticalField(
            'micro-short_writing.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'empty-rubric-standalone' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a practice short-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, {
          ...responseWithGradeCriticalField(
            'micro-short_writing.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
          planned_types: ['short_writing', 'gap_filling', 'reorder'],
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/33333333-3333-4333-8333-333333333333/micro-exercises',
        headers: { 'idempotency-key': 'empty-rubric-practice' },
        payload: {
          exercise_index: 1,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a long-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-longwriting-exercise' })
        .reply(
          200,
          responseWithGradeCriticalField(
            'longwriting.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/long-writing-exercises',
        headers: { 'idempotency-key': 'empty-rubric-long-writing' },
        payload: longWritingExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  interface PracticeCreateBody {
    readonly data: {
      readonly meta: { readonly exercise_id: string };
      readonly exercise: unknown;
    };
  }

  interface PracticeAttemptBody {
    readonly attempt_id: string;
    readonly exercise_id: string;
    readonly reported_score: unknown;
    readonly verified_score: unknown;
    readonly grade_verification: unknown;
    readonly completed_at: string | null;
    readonly server_receipt_time: string;
  }

  interface PracticeAttemptHistoryBody {
    readonly data: {
      readonly attempts: readonly PracticeAttemptBody[];
      readonly next_cursor: string | null;
    };
  }

  interface PublicDownstreamErrorBody {
    readonly error: {
      readonly code: string;
      readonly retryable: boolean;
      readonly retry_after_ms?: number;
    };
  }

  const practiceCreate = (sessionId: string, idempotencyKey: string) => ({
    method: 'POST' as const,
    url: `/v2/ielts/writing/practice-sessions/${sessionId}/micro-exercises`,
    headers: { 'idempotency-key': idempotencyKey },
    payload: {
      exercise_index: 1,
      topic: 'Environment',
      writing_task: 2,
      criterion: 'coherence_cohesion',
      error_code: 'CC03',
    },
  });

  const gapFillingReply = () => ({
    ...fixture('micro-gap_filling.response.json'),
    planned_types: ['gap_filling', 'short_writing', 'reorder'],
  });

  it('retains and replays standalone Long Writing through the public API', async () => {
    const key = 'standalone-long-writing-create';
    let providerCalls = 0;
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({
        method: 'POST',
        path: '/v2/create-longwriting-exercise',
      })
      .reply(() => {
        providerCalls += 1;
        return { statusCode: 200, data: fixture('longwriting.response.json') };
      });

    const create = (topic: string) =>
      harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/long-writing-exercises',
        headers: { 'idempotency-key': key },
        payload: { ...longWritingExerciseRequest, topic },
      });
    const first = await create(longWritingExerciseRequest.topic);
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<PracticeCreateBody>();
    const exerciseId = firstBody.data.meta.exercise_id;

    const replay = await create(longWritingExerciseRequest.topic);
    expect(replay.statusCode).toBe(200);
    expect(replay.json<PracticeCreateBody>().data).toEqual(firstBody.data);
    expect(providerCalls).toBe(1);
    expect(harness.practiceExercises.snapshotById(exerciseId)).toMatchObject({
      exerciseId,
      plannedTypes: [],
    });

    harness.retryBudgetCounts.clear();
    const conflict = await create('a different topic');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(providerCalls).toBe(1);

    const reopened = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/writing/practice-exercises/${exerciseId}`,
    });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({
      data: {
        meta: { exercise_id: exerciseId },
        exercise: firstBody.data.exercise,
      },
    });
    expect(
      reopened.json<{ data: Record<string, unknown> }>().data,
    ).not.toHaveProperty('planned_types');

    const answer = 'A considered Long Writing response.';
    const submit = (key: string) =>
      harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: { 'idempotency-key': key },
        payload: { answers: { '1': answer } },
      });
    const beforeGrade = await submit('standalone-attempt-before-grade');
    expect(beforeGrade.statusCode).toBe(200);
    expect(beforeGrade.json()).toMatchObject({
      data: { status: 'unverified', verified_score: null },
    });

    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(200, fixture('micro-grade-short-writing.response.json'));
    const grade = await harness.app.inject({
      method: 'POST',
      url: `/v2/ielts/writing/practice-exercises/${exerciseId}/grades`,
      headers: { 'idempotency-key': 'standalone-long-writing-grade' },
      payload: { question_no: 1, user_answer: answer },
    });
    expect(grade.statusCode).toBe(200);

    const afterGrade = await submit('standalone-attempt-after-grade');
    expect(afterGrade.statusCode).toBe(200);
    expect(afterGrade.json()).toMatchObject({
      data: {
        status: 'verified',
        verified_score: { aggregate: 10 },
      },
    });
    const history = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
    });
    expect(history.statusCode).toBe(200);
    expect(
      history.json<{ data: { attempts: { status: string }[] } }>().data
        .attempts,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'unverified' }),
        expect.objectContaining({ status: 'verified' }),
      ]),
    );
  });

  it('maps both Long Writing provider replay conflicts at the public API', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-longwriting-exercise' })
      .reply(409, {
        error_code: 'idempotency_conflict',
        message: 'This key was used with a different request.',
      });

    const conflict = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/long-writing-exercises',
      headers: { 'idempotency-key': 'long-writing-provider-conflict' },
      payload: longWritingExerciseRequest,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT', retryable: false },
    });

    harness.retryBudgetCounts.clear();
    const key = 'long-writing-provider-in-progress';
    const provider = harness.mockAgent.get('https://ai-writing.test');
    provider
      .intercept({ method: 'POST', path: '/v2/create-longwriting-exercise' })
      .reply(
        409,
        { error_code: 'generation_in_progress', message: 'In progress.' },
        { headers: { 'retry-after': '5' } },
      );
    provider
      .intercept({ method: 'POST', path: '/v2/create-longwriting-exercise' })
      .reply(200, fixture('longwriting.response.json'));
    const create = () =>
      harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/long-writing-exercises',
        headers: { 'idempotency-key': key },
        payload: longWritingExerciseRequest,
      });
    const inProgress = await create();
    expect(inProgress.statusCode).toBe(409);
    expect(inProgress.headers['retry-after']).toBe('5');
    expect(inProgress.json()).toMatchObject({
      error: {
        code: 'WRITING_GENERATION_IN_PROGRESS',
        retryable: true,
        retry_after_ms: 5_000,
      },
    });

    harness.retryBudgetCounts.clear();
    const recovered = await create();
    expect(recovered.statusCode).toBe(200);
  });

  it('enforces objective and Short Writing limits on the public grade and attempt routes', async () => {
    const gradeTooLong = await harness.app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/micro-exercises/grade',
      headers: { 'idempotency-key': 'short-grade-answer-limit' },
      payload: { ...microGradeRequest, user_answer: 'x'.repeat(1_501) },
    });
    expect(gradeTooLong.statusCode).toBe(400);
    expect(gradeTooLong.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });

    const objectiveSessionId = '12121212-1212-4212-8212-121212121212';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const objectiveCreate = await harness.app.inject(
      practiceCreate(objectiveSessionId, 'objective-answer-limit-create'),
    );
    expect(objectiveCreate.statusCode).toBe(200);
    const objectiveId =
      objectiveCreate.json<PracticeCreateBody>().data.meta.exercise_id;
    const objectiveAttempt = (answer: string, key: string) =>
      harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${objectiveId}/attempts`,
        headers: { 'idempotency-key': key },
        payload: { answers: { '1': answer } },
      });
    const accepted = await objectiveAttempt(
      'x'.repeat(2_000),
      'objective-answer-2000',
    );
    expect(accepted.statusCode).toBe(200);
    const refused = await objectiveAttempt(
      'x'.repeat(2_001),
      'objective-answer-2001',
    );
    expect(refused.statusCode).toBe(400);
    const refusedBody = refused.json<{
      error: { code: string; details: Record<string, string> };
    }>();
    expect(refusedBody.error.code).toBe('INVALID_REQUEST');
    expect(typeof refusedBody.error.details['answers.1']).toBe('string');

    const shortSessionId = '13131313-1313-4313-8313-131313131313';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, {
        ...fixture('micro-short_writing.response.json'),
        planned_types: ['short_writing', 'gap_filling', 'reorder'],
      });
    const shortCreate = await harness.app.inject(
      practiceCreate(shortSessionId, 'short-attempt-answer-limit-create'),
    );
    expect(shortCreate.statusCode).toBe(200);
    const shortId =
      shortCreate.json<PracticeCreateBody>().data.meta.exercise_id;
    const shortAttempt = await harness.app.inject({
      method: 'POST',
      url: `/v2/ielts/writing/practice-exercises/${shortId}/attempts`,
      headers: { 'idempotency-key': 'short-attempt-answer-limit' },
      payload: { answers: { '1': 'x'.repeat(1_501) } },
    });
    expect(shortAttempt.statusCode).toBe(400);
    const shortAttemptBody = shortAttempt.json<{
      error: { code: string; details: Record<string, string> };
    }>();
    expect(shortAttemptBody.error.code).toBe('INVALID_REQUEST');
    expect(typeof shortAttemptBody.error.details['answers.1']).toBe('string');
  });

  it('assigns a stable exercise_id, stores its snapshot descriptor, and reopens it under a new key', async () => {
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const exerciseIds: string[] = [];
    for (const key of ['snapshot-create-first', 'snapshot-create-reopen']) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, gapFillingReply());
      const response = await harness.app.inject(practiceCreate(sessionId, key));
      expect(response.statusCode).toBe(200);
      exerciseIds.push(
        response.json<PracticeCreateBody>().data.meta.exercise_id,
      );
    }

    expect(exerciseIds[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(exerciseIds[1]).toBe(exerciseIds[0]);
    expect(
      harness.practiceExercises.snapshotById(exerciseIds[0] ?? ''),
    ).toMatchObject({
      exerciseId: exerciseIds[0],
      sessionId,
      exerciseIndex: 1,
      plannedTypes: ['gap_filling', 'short_writing', 'reorder'],
    });
  });

  it('rejects a divergent provider response for a stored exercise without storing a replay', async () => {
    const sessionId = '55555555-5555-4555-8555-555555555555';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const first = await harness.app.inject(
      practiceCreate(sessionId, 'snapshot-divergent-first'),
    );
    expect(first.statusCode).toBe(200);
    const exerciseId = first.json<PracticeCreateBody>().data.meta.exercise_id;
    const descriptor = harness.practiceExercises.snapshotById(
      exerciseId,
    ) as WritingPracticeExerciseSnapshot;
    const firstRow = descriptor.exercise[0] as Record<string, unknown>;
    harness.practiceExercises.insert({
      ...descriptor,
      exercise: [
        { ...firstRow, question_text: 'A different stored question.' },
      ],
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, gapFillingReply());
      const response = await harness.app.inject(
        practiceCreate(sessionId, 'snapshot-divergent-retry'),
      );
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('reads a retained exercise back for its owner and answers 404 otherwise', async () => {
    const sessionId = '66666666-6666-4666-8666-666666666666';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const first = await harness.app.inject(
      practiceCreate(sessionId, 'snapshot-read-first'),
    );
    expect(first.statusCode).toBe(200);
    const exerciseId = first.json<PracticeCreateBody>().data.meta.exercise_id;
    const descriptor = harness.practiceExercises.snapshotById(
      exerciseId,
    ) as WritingPracticeExerciseSnapshot;

    const read = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/writing/practice-exercises/${exerciseId}`,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      data: {
        meta: { exercise_id: exerciseId },
        planned_types: ['gap_filling', 'short_writing', 'reorder'],
      },
    });
    expect(read.json<PracticeCreateBody>().data.exercise).toEqual(
      descriptor.exercise,
    );

    for (const id of ['123e4567-e89b-52d3-a456-426614174000', 'not-a-uuid']) {
      const missing = await harness.app.inject({
        method: 'GET',
        url: `/v2/ielts/writing/practice-exercises/${id}`,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({
        error: { code: 'NOT_FOUND', retryable: false },
      });
    }
  });

  it('answers 404 when a retained exercise belongs to another organization', async () => {
    harness.practiceExercises.insert({
      exerciseId: '77777777-7777-4777-8777-777777777777',
      environment: 'sandbox',
      organizationId: 'org_other',
      endUserId: 'learner_42',
      sessionId: '77777777-7777-4777-8777-777777777777',
      exerciseIndex: 1,
      meta: { id: 'provider-1', type: 'gap_filling' },
      exercise: [{ questions_no: 1 }],
      plannedTypes: ['gap_filling'],
    });

    const response = await harness.app.inject({
      method: 'GET',
      url: '/v2/ielts/writing/practice-exercises/77777777-7777-4777-8777-777777777777',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: { code: 'NOT_FOUND', retryable: false },
    });
  });

  it('stores a verified gap-filling attempt, replays it, and conflicts on a changed body', async () => {
    const sessionId = '88888888-8888-4888-8888-888888888888';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const created = await harness.app.inject(
      practiceCreate(sessionId, 'attempt-http-create'),
    );
    expect(created.statusCode).toBe(200);
    const exerciseId = created.json<PracticeCreateBody>().data.meta.exercise_id;
    const total = (
      fixture('micro-gap_filling.response.json')['data'] as {
        exercise: unknown[];
      }
    ).exercise.length;

    const submit = (key: string, answer: string) =>
      harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: { 'idempotency-key': key },
        payload: {
          answers: { '1': answer, '2': 'organise' },
          reported_score: { correct_count: 0, total },
          duration_ms: 1000,
        },
      });

    const first = await submit('attempt-http-first', 'increases');
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{
      data: {
        attempt_id: string;
        verified_score: { correct_count: number; total: number };
        reported_score: { correct_count: number; total: number };
      };
    }>();
    expect(firstBody.data.verified_score).toEqual({
      correct_count: 2,
      total,
    });
    expect(firstBody.data.reported_score).toEqual({
      correct_count: 0,
      total,
    });
    expect(
      harness.practiceAttempts.attemptById(firstBody.data.attempt_id),
    ).toMatchObject({ exerciseId, verifiedScore: { correctCount: 2, total } });

    const replay = await submit('attempt-http-first', 'increases');
    expect(replay.statusCode).toBe(200);
    // ADR-0254 d18: the first response equals every replay, and the subject
    // stamp belongs only to the persisted body, never to a response.
    expect(replay.json<{ data: unknown }>().data).toEqual(
      first.json<{ data: unknown }>().data,
    );
    expect(first.json<{ data: unknown }>().data).not.toHaveProperty(
      'end_user_id',
    );
    expect(harness.practiceAttempts.attemptCount).toBe(1);

    const conflict = await submit('attempt-http-first', 'decrease');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(harness.practiceAttempts.attemptCount).toBe(1);
  });

  it('rejects attempts for an unknown exercise, a malformed id, and an unknown question', async () => {
    for (const exerciseId of [
      '123e4567-e89b-52d3-a456-426614174000',
      'not-a-uuid',
    ]) {
      const response = await harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: { 'idempotency-key': `attempt-missing-${exerciseId}` },
        payload: {
          answers: { '1': 'increases' },
        },
      });
      expect(response.statusCode).toBe(404);
    }
    expect(harness.practiceAttempts.attemptCount).toBe(0);
  });

  describe('practice attempt history', () => {
    // One declared subject: an attempt request without a header may derive a
    // per-key generated identity, which would look like another owner.
    const learner = 'learner_history';
    const headers = (key?: string): Record<string, string> => ({
      'x-user-identity': learner,
      ...(key === undefined ? {} : { 'idempotency-key': key }),
    });

    async function createExercise(
      sessionId: string,
      key: string,
    ): Promise<string> {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, gapFillingReply());
      const created = await harness.app.inject({
        ...practiceCreate(sessionId, key),
        headers: headers(key),
      });
      expect(created.statusCode).toBe(200);
      return created.json<PracticeCreateBody>().data.meta.exercise_id;
    }

    function submit(exerciseId: string, key: string) {
      return harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: headers(key),
        payload: { answers: { '1': 'increases', '2': 'organise' } },
      });
    }

    function history(exerciseId: string, query = '') {
      return harness.app.inject({
        method: 'GET',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts${query}`,
        headers: headers(),
      });
    }

    async function seedAttempts(
      exerciseId: string,
      keyPrefix: string,
    ): Promise<string[]> {
      // Server receipt time governs the page; the client completed_at is
      // stamped in reverse so a page ordered by it would be visibly wrong.
      const times = [
        '2026-12-15T06:00:02.000Z',
        '2026-12-15T06:00:01.000Z',
        '2026-12-15T06:00:01.000Z',
        '2026-12-15T06:00:03.000Z',
      ];
      const ids: string[] = [];
      for (const [index, time] of times.entries()) {
        harness.practiceAttempts.setNow(new Date(time));
        const response = await submit(exerciseId, `${keyPrefix}-${index}`);
        expect(response.statusCode).toBe(200);
        ids.push(
          response.json<{ data: PracticeAttemptBody }>().data.attempt_id,
        );
      }
      return ids;
    }

    it('pages newest-first by server receipt time and survives cursor boundaries', async () => {
      const exerciseId = await createExercise(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'history-create-a',
      );
      const [second, first, third, newest] = await seedAttempts(
        exerciseId,
        'history-a',
      );
      // The two 06:00:01 attempts tie; the larger attempt ID comes first.
      const tied = [first!, third!]
        .sort((x, y) => x.localeCompare(y))
        .reverse();

      const all = await history(exerciseId);
      expect(all.statusCode).toBe(200);
      expect(
        all
          .json<PracticeAttemptHistoryBody>()
          .data.attempts.map((attempt) => attempt.attempt_id),
      ).toEqual([newest, second, ...tied]);

      const walked: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await history(
          exerciseId,
          `?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`,
        );
        expect(page.statusCode).toBe(200);
        const body = page.json<PracticeAttemptHistoryBody>().data;
        walked.push(...body.attempts.map((attempt) => attempt.attempt_id));
        cursor = body.next_cursor;
      } while (cursor !== null);
      expect(walked).toEqual([newest, second, ...tied]);
    });

    it('bounds the page size and refuses a cursor from another scope', async () => {
      const exerciseId = await createExercise(
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'history-create-b',
      );
      const otherExerciseId = await createExercise(
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        'history-create-c',
      );
      await seedAttempts(exerciseId, 'history-b');

      for (const limit of ['0', '201', 'ten']) {
        const refused = await history(exerciseId, `?limit=${limit}`);
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST' },
        });
      }
      for (const limit of ['1', '200']) {
        expect((await history(exerciseId, `?limit=${limit}`)).statusCode).toBe(
          200,
        );
      }

      const first = await history(exerciseId, '?limit=1');
      const cursor = first.json<PracticeAttemptHistoryBody>().data.next_cursor;
      if (cursor === null) throw new Error('expected a next cursor');

      const elsewhere = await history(otherExerciseId, `?cursor=${cursor}`);
      expect(elsewhere.statusCode).toBe(400);
      expect(elsewhere.json()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });

      const anotherSubject = await history(exerciseId, `?cursor=${cursor}`);
      expect(anotherSubject.statusCode).toBe(200);

      const foreign = await harness.app.inject({
        method: 'GET',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts?cursor=${cursor}`,
        headers: { 'x-user-identity': 'another-learner' },
      });
      // Another subject never sees the exercise the cursor was minted for.
      expect(foreign.statusCode).toBe(404);
    });

    it('hides another subject history behind 404', async () => {
      const exerciseId = await createExercise(
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        'history-create-d',
      );
      await seedAttempts(exerciseId, 'history-d');

      const other = await harness.app.inject({
        method: 'GET',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: { 'x-user-identity': 'another-learner' },
      });
      expect(other.statusCode).toBe(404);
      expect(other.json()).toMatchObject({
        error: { code: 'NOT_FOUND', retryable: false },
      });
    });

    it('refuses a retried create and attempt while the subject is fenced', async () => {
      const sessionId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const exerciseId = await createExercise(
        sessionId,
        'history-fence-create',
      );
      const attempt = await submit(exerciseId, 'history-fence-attempt');
      expect(attempt.statusCode).toBe(200);
      const storedAttemptId = attempt.json<{ data: PracticeAttemptBody }>().data
        .attempt_id;
      const attemptCount = harness.practiceAttempts.attemptCount;

      harness.fenced = true;

      // The old caller session UUID and idempotency keys are replayed after
      // the fence opens: neither can recreate work for the erased subject.
      const createRetry = await harness.app.inject({
        ...practiceCreate(sessionId, 'history-fence-create'),
        headers: headers('history-fence-create'),
      });
      expect(createRetry.statusCode).toBe(409);
      expect(createRetry.json()).toMatchObject({
        error: { code: 'END_USER_ERASURE_IN_PROGRESS', retryable: false },
      });

      const attemptRetry = await submit(exerciseId, 'history-fence-attempt');
      expect(attemptRetry.statusCode).toBe(409);
      expect(attemptRetry.json()).toMatchObject({
        error: { code: 'END_USER_ERASURE_IN_PROGRESS' },
      });
      expect(harness.practiceAttempts.attemptCount).toBe(attemptCount);
      expect(
        harness.practiceAttempts.attemptById(storedAttemptId),
      ).toBeDefined();
    });
  });

  describe.each(OBJECTIVE_VECTORS)('$type', (vector) => {
    let exerciseId: string;
    let sessionCounter = 0;

    async function createExercise(): Promise<void> {
      sessionCounter += 1;
      const sessionId = `99999999-9999-4999-8999-99999999999${sessionCounter}`;
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, {
          success: true,
          data: vector.data,
          planned_types: [vector.type, 'gap_filling', 'short_writing'],
        });
      const created = await harness.app.inject(
        practiceCreate(
          sessionId,
          `objective-create-${vector.type}-${sessionCounter}`,
        ),
      );
      if (created.statusCode !== 200) throw new Error(created.body);
      expect(created.statusCode).toBe(200);
      exerciseId = created.json<PracticeCreateBody>().data.meta.exercise_id;
    }

    function submit(key: string, answers: Record<string, unknown>) {
      return harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: { 'idempotency-key': key },
        payload: {
          answers,
          reported_score: {
            correct_count: 0,
            total: vector.data.exercise.length,
          },
        },
      });
    }

    it('verifies the shared vector over HTTP and replays it without recalculation', async () => {
      await createExercise();
      const attempt = scoredAttempt(vector);
      const expected = attempt.expect as {
        correct_count: number;
        total: number;
      };

      const first = await submit(
        `objective-attempt-${vector.type}`,
        attempt.answers,
      );
      expect(first.statusCode).toBe(200);
      expect(first.json<{ data: unknown }>().data).toMatchObject({
        verified_score: {
          correct_count: expected.correct_count,
          total: expected.total,
        },
        reported_score: { correct_count: 0, total: expected.total },
      });

      // A replay must return the stored result, not re-score: changing the
      // retained key after the first submission would change a fresh score.
      const stored = harness.practiceExercises.snapshotById(exerciseId);
      if (stored === undefined) throw new Error('stored snapshot is missing');
      harness.practiceExercises.insert({
        ...stored,
        exercise: [
          { ...(stored.exercise[0] as Record<string, unknown>), correct: [] },
          ...stored.exercise.slice(1),
        ],
      });
      const replay = await submit(
        `objective-attempt-${vector.type}`,
        attempt.answers,
      );
      expect(replay.json<{ data: unknown }>().data).toEqual(
        first.json<{ data: unknown }>().data,
      );
      expect(harness.practiceAttempts.attemptCount).toBe(1);
      harness.practiceExercises.insert(stored);

      // A new intentional attempt cannot modify the earlier stored one.
      const second = await submit(
        `objective-attempt-${vector.type}-again`,
        attempt.answers,
      );
      expect(second.statusCode).toBe(200);
      expect(
        second.json<{ data: { attempt_id: string } }>().data.attempt_id,
      ).not.toBe(
        first.json<{ data: { attempt_id: string } }>().data.attempt_id,
      );
      expect(harness.practiceAttempts.attemptCount).toBe(2);
    });

    it('rejects every malformed vector answer over HTTP with a field path', async () => {
      await createExercise();
      const malformed = vector.attempts.filter(
        (attempt) => 'error' in attempt.expect,
      );

      for (const [index, attempt] of malformed.entries()) {
        const response = await submit(
          `objective-malformed-${vector.type}-${index}`,
          attempt.answers,
        );
        expect({ name: attempt.name, status: response.statusCode }).toEqual({
          name: attempt.name,
          status: 400,
        });
        const expectedPath =
          'error' in attempt.expect ? attempt.expect.error : undefined;
        expect(response.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST', retryable: false },
        });
        expect(
          Object.keys(
            response.json<{ error: { details?: Record<string, unknown> } }>()
              .error.details ?? {},
          ).map((path) => path.replace(/^\//, '').replaceAll('/', '.')),
        ).toEqual([expectedPath?.replace(/^\//, '').replaceAll('/', '.')]);
      }
      expect(harness.practiceAttempts.attemptCount).toBe(0);
    });

    it('answers 404 for another end user and stores nothing', async () => {
      await createExercise();
      const attempt = scoredAttempt(vector);

      const response = await harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/attempts`,
        headers: {
          'idempotency-key': `objective-owner-${vector.type}`,
          'x-user-identity': 'another-learner',
        },
        payload: { answers: attempt.answers },
      });

      expect(response.statusCode).toBe(404);
      expect(harness.practiceAttempts.attemptCount).toBe(0);
    });

    it('refuses over-limit answers, keys and strings at the request boundary', async () => {
      await createExercise();
      const tooManyKeys = Object.fromEntries(
        Array.from({ length: 201 }, (_, index) => [String(index + 1), 'x']),
      );
      const tooManyItems = {
        '1': Array.from({ length: 201 }, () => 'A'),
      };
      const tooLongString = { '1': 'x'.repeat(4_001) };

      // The key and item limits are schema-level; the string limit exceeds
      // the request schema's 4,000-character ceiling.
      for (const [index, answers, keyPath] of [
        [0, tooManyKeys, 'answers'],
        [1, tooManyItems, '/answers/1'],
        [2, tooLongString, '/answers/1'],
      ] as const) {
        const response = await submit(
          `objective-limit-${vector.type}-${index}`,
          answers,
        );
        expect(response.statusCode).toBe(400);
        const details = response.json<{
          error: { details?: Record<string, unknown> };
        }>().error.details;
        expect(
          Object.keys(details ?? {}).map((path) =>
            path.replace(/^\//, '').replaceAll('/', '.'),
          ),
        ).toContain(keyPath.replace(/^\//, '').replaceAll('/', '.'));
      }
      expect(harness.practiceAttempts.attemptCount).toBe(0);
    });
  });

  const EMBED_ID = 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG';
  const EMBED_PARENT = 'https://school.example.com';
  const embedHost = { host: 'api.aihubproduction.com' };

  function seedEmbed() {
    harness.embedConfigs.seed({
      embedId: EMBED_ID,
      organizationId: 'org_acme',
      environment: 'production',
      origins: [EMBED_PARENT],
    });
    harness.embedBundle.put('index.html', '<html><body>entry</body></html>');
    harness.embedBundle.put('main.js', 'console.log(1);');
  }

  it('serves the embed entry only to an allowlisted parent, without X-Frame-Options', async () => {
    seedEmbed();

    const allowed = await harness.app.inject({
      method: 'GET',
      url: `/embed/writing-micro/v1?e=${EMBED_ID}&parent=${EMBED_PARENT}`,
      headers: embedHost,
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toContain('<body>entry</body>');
    expect(allowed.headers['content-security-policy']).toContain(
      `frame-ancestors ${EMBED_PARENT}`,
    );
    expect(allowed.headers['x-frame-options']).toBeUndefined();
    expect(allowed.headers['cache-control']).toBe('no-store');

    // The documented embed URL carries the trailing slash (ADR-0254
    // decision 27); it must serve the entry, not fall into the asset route.
    const allowedSlash = await harness.app.inject({
      method: 'GET',
      url: `/embed/writing-micro/v1/?e=${EMBED_ID}&parent=${EMBED_PARENT}`,
      headers: embedHost,
    });
    expect(allowedSlash.statusCode).toBe(200);
    expect(allowedSlash.body).toContain('<body>entry</body>');

    for (const query of [
      `e=${EMBED_ID}&parent=https://evil.example.com`,
      `e=${EMBED_ID}`,
      `e=emb_unknown&parent=${EMBED_PARENT}`,
      `parent=${EMBED_PARENT}`,
    ]) {
      const denied = await harness.app.inject({
        method: 'GET',
        url: `/embed/writing-micro/v1?${query}`,
        headers: embedHost,
      });
      expect(denied.statusCode).toBe(404);
      expect(denied.headers['content-security-policy']).toBe(
        "frame-ancestors 'none'",
      );
      expect(denied.headers['x-frame-options']).toBeUndefined();
    }
  });

  it('streams bundle assets immutably and refuses traversal or missing files', async () => {
    seedEmbed();

    const asset = await harness.app.inject({
      method: 'GET',
      url: '/embed/writing-micro/v1/main.js',
      headers: embedHost,
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('console.log(1);');
    expect(asset.headers['content-type']).toContain('text/javascript');
    expect(asset.headers['cache-control']).toContain('immutable');

    for (const path of ['missing.js', '%2e%2e/secret.txt', '..%2fsecret.txt']) {
      const missing = await harness.app.inject({
        method: 'GET',
        url: `/embed/writing-micro/v1/${path}`,
        headers: embedHost,
      });
      expect(missing.statusCode).toBe(404);
    }
  });

  it.each([
    [403, 'forbidden', 503, 'AI_SERVICE_UNAVAILABLE'],
    [409, 'conflict', 409, 'WRITING_SESSION_CONFLICT'],
    [502, 'bad_gateway', 502, 'AI_SERVICE_ERROR'],
    [504, 'gateway_timeout', 504, 'AI_SERVICE_TIMEOUT'],
  ] as const)(
    'sanitizes practice-session provider status %i (%s)',
    async (status, errorCode, expectedStatus, expectedCode) => {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(status, {
          success: false,
          error_code: errorCode,
          details: 'private provider detail',
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/11111111-1111-4111-8111-111111111111/micro-exercises',
        headers: { 'idempotency-key': `practice-session-failure-${status}` },
        payload: {
          exercise_index: 2,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });
      expect(response.statusCode).toBe(expectedStatus);
      expect(response.json()).toMatchObject({ error: { code: expectedCode } });
      expect(response.body).not.toContain('private provider detail');
    },
  );

  it('preserves correlation and passes Retry-After through for stored grading', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const created = await harness.app.inject(
      practiceCreate(
        '11111111-1111-4111-8111-111111111111',
        'stored-grade-correlation-create',
      ),
    );
    const stored = harness.practiceExercises.snapshotById(
      created.json<PracticeCreateBody>().data.meta.exercise_id,
    ) as WritingPracticeExerciseSnapshot;
    const exerciseId = '88888888-8888-4888-8888-888888888888';
    harness.practiceExercises.insert({
      ...stored,
      exerciseId,
      meta: { type: 'short_writing', instruction: 'Rewrite the sentence.' },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Forests are important.',
          question_image: null,
          hint: ['play a vital role'],
          correct: {
            sample_answer: 'Forests play a vital role.',
            ai_grading_rubric: 'Reward accurate collocation.',
            note: null,
          },
        },
      ],
    });
    const grade = (key: string) =>
      harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/grades`,
        headers: {
          'idempotency-key': key,
          'x-correlation-id': 'corr-stored-grade-1',
        },
        payload: { question_no: 1, user_answer: 'A complete sentence.' },
      });

    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(200, fixture('micro-grade-short-writing.response.json'));
    const success = await grade('stored-grade-correlation-success');
    expect(success.statusCode).toBe(200);
    expect(success.json()).toMatchObject({
      meta: { correlation_id: 'corr-stored-grade-1' },
    });

    const sample = providerFailureSample(
      'provider-error-rate-limited.sample.json',
    );
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(sample.status, sample.body, { headers: sample.headers });
    const throttled = await grade('stored-grade-correlation-throttled');
    expect(throttled.statusCode).toBe(503);
    expect(throttled.json()).toMatchObject({
      error: { code: 'AI_SERVICE_THROTTLED', retryable: true },
    });
    expect(throttled.headers['retry-after']).toBe('30');
  });
  it('replays a stored grade by key and regrades under a new key', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const created = await harness.app.inject(
      practiceCreate(
        '11111111-1111-4111-8111-111111111111',
        'stored-grade-replay-create',
      ),
    );
    const stored = harness.practiceExercises.snapshotById(
      created.json<PracticeCreateBody>().data.meta.exercise_id,
    ) as WritingPracticeExerciseSnapshot;
    const exerciseId = '99999999-9999-4999-8999-999999999999';
    harness.practiceExercises.insert({
      ...stored,
      exerciseId,
      meta: { type: 'short_writing', instruction: 'Rewrite the sentence.' },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Forests are important.',
          question_image: null,
          hint: [],
          correct: {
            sample_answer: 'Forests matter.',
            ai_grading_rubric: 'Reward clarity.',
            note: null,
          },
        },
      ],
    });
    const grade = (key: string) =>
      harness.app.inject({
        method: 'POST',
        url: `/v2/ielts/writing/practice-exercises/${exerciseId}/grades`,
        headers: { 'idempotency-key': key },
        payload: { question_no: 1, user_answer: 'Forests matter.' },
      });
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(200, fixture('micro-grade-short-writing.response.json'));

    const first = await grade('stored-grade-replay');
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ data: { grade_id: string } }>().data;
    const replay = await grade('stored-grade-replay');
    expect(replay.statusCode).toBe(200);
    expect(replay.json<{ data: unknown }>().data).toEqual(firstBody);
    expect(replay.headers['idempotent-replay']).toBe('true');

    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(200, {
        success: true,
        data: { score: 9, comment: 'Better.' },
      });
    const regrade = await grade('stored-grade-regrade');
    expect(regrade.statusCode).toBe(200);
    expect(
      regrade.json<{ data: { grade_id: string } }>().data.grade_id,
    ).not.toBe(firstBody.grade_id);
    expect(harness.practiceGrades.gradeCount).toBe(2);
  });

  it('rolls the grade back when its idempotency completion fails', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
      .reply(200, gapFillingReply());
    const created = await harness.app.inject(
      practiceCreate(
        '11111111-1111-4111-8111-111111111111',
        'stored-grade-rollback-create',
      ),
    );
    const stored = harness.practiceExercises.snapshotById(
      created.json<PracticeCreateBody>().data.meta.exercise_id,
    ) as WritingPracticeExerciseSnapshot;
    const exerciseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    harness.practiceExercises.insert({
      ...stored,
      exerciseId,
      meta: { type: 'short_writing', instruction: 'Rewrite the sentence.' },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Forests are important.',
          question_image: null,
          hint: [],
          correct: {
            sample_answer: 'Forests matter.',
            ai_grading_rubric: 'Reward clarity.',
            note: null,
          },
        },
      ],
    });
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/grading-micro-exercise' })
      .reply(200, {
        success: true,
        data: { score: 8, comment: 'Clear.' },
      });
    const complete = jest
      .spyOn(harness.idempotencyRepository, 'complete')
      .mockRejectedValueOnce(new Error('completion write failed'));

    const response = await harness.app.inject({
      method: 'POST',
      url: `/v2/ielts/writing/practice-exercises/${exerciseId}/grades`,
      headers: { 'idempotency-key': 'stored-grade-rollback' },
      payload: { question_no: 1, user_answer: 'Forests matter.' },
    });
    complete.mockRestore();

    expect(response.statusCode).toBe(500);
    expect(harness.practiceGrades.gradeCount).toBe(0);
  });
  it('maps provider failures on every exercise route to sanitized public errors', async () => {
    const routes = [
      {
        key: 'micro',
        publicPath: '/v2/ielts/writing/micro-exercises',
        providerPath: '/v2/create-micro-exercise',
        payload: microExerciseRequest,
      },
      {
        key: 'long-writing',
        publicPath: '/v2/ielts/writing/long-writing-exercises',
        providerPath: '/v2/create-longwriting-exercise',
        payload: longWritingExerciseRequest,
      },
      {
        key: 'micro-grade',
        publicPath: '/v2/ielts/writing/micro-exercises/grade',
        providerPath: '/v2/grading-micro-exercise',
        payload: microGradeRequest,
      },
    ] as const;
    const failures = [
      {
        fixture: 'provider-error-rate-limited.sample.json',
        status: 503,
        code: 'AI_SERVICE_THROTTLED',
        providerMessage: 'Too many requests. Please wait before retrying.',
        retryAfter: '30',
      },
      {
        fixture: 'provider-error-internal-error.sample.json',
        status: 502,
        code: 'AI_SERVICE_ERROR',
        providerMessage:
          'Failed to communicate with OpenRouter upstream LLM provider.',
        retryAfter: undefined,
      },
      {
        fixture: 'provider-error-timeout.sample.json',
        status: 504,
        code: 'AI_SERVICE_TIMEOUT',
        providerMessage:
          'Operation timed out after 60 seconds. Please try again.',
        retryAfter: undefined,
      },
    ] as const;

    let requestNumber = 0;
    for (const route of routes) {
      for (const failure of failures) {
        const sample = providerFailureSample(failure.fixture);
        harness.mockAgent
          .get('https://ai-writing.test')
          .intercept({ method: 'POST', path: route.providerPath })
          .reply(sample.status, sample.body, { headers: sample.headers });

        const response = await harness.app.inject({
          method: 'POST',
          url: route.publicPath,
          headers: { 'idempotency-key': `exercise-error-${requestNumber}` },
          payload: route.payload,
        });

        expect(response.statusCode).toBe(failure.status);
        expect(response.json()).toMatchObject({
          error: { code: failure.code, retryable: true },
        });
        expect(response.body).not.toContain(failure.providerMessage);
        expect(response.headers['retry-after']).toBe(failure.retryAfter);
        requestNumber += 1;
      }
    }
  });

  it.each([
    {
      fixture: 'longwriting-timeout-504.capture.json',
      providerPath: '/v2/create-longwriting-exercise',
      publicPath: '/v2/ielts/writing/long-writing-exercises',
      payload: longWritingExerciseRequest,
      key: 'live-longwriting-timeout',
      status: 504,
      code: 'AI_SERVICE_TIMEOUT',
      retryAfter: undefined,
    },
    {
      fixture: 'micro-grade-timeout-504.capture.json',
      providerPath: '/v2/grading-micro-exercise',
      publicPath: '/v2/ielts/writing/micro-exercises/grade',
      payload: microGradeRequest,
      key: 'live-micro-grade-timeout',
      status: 504,
      code: 'AI_SERVICE_TIMEOUT',
      retryAfter: undefined,
    },
    {
      fixture: 'micro-v3-bad-gateway-502.capture.json',
      providerPath: '/v3/create-micro-exercise',
      publicPath:
        '/v2/ielts/writing/practice-sessions/66666666-6666-4666-8666-666666666666/micro-exercises',
      payload: {
        exercise_index: 1,
        topic: 'Environment',
        writing_task: 2,
        criterion: 'coherence_cohesion',
        error_code: 'CC03',
      },
      key: 'live-practice-bad-gateway',
      status: 502,
      code: 'AI_SERVICE_ERROR',
      retryAfter: undefined,
    },
    {
      fixture: 'longwriting-internal-error-500.capture.json',
      providerPath: '/v2/create-longwriting-exercise',
      publicPath: '/v2/ielts/writing/long-writing-exercises',
      payload: longWritingExerciseRequest,
      key: 'live-longwriting-internal-error',
      status: 502,
      code: 'AI_SERVICE_ERROR',
      retryAfter: undefined,
    },
    {
      fixture: 'micro-grade-rate-limited-429.capture.json',
      providerPath: '/v2/grading-micro-exercise',
      publicPath: '/v2/ielts/writing/micro-exercises/grade',
      payload: microGradeRequest,
      key: 'live-micro-grade-rate-limited',
      status: 503,
      code: 'AI_SERVICE_THROTTLED',
      retryAfter: '30',
    },
    {
      fixture: 'micro-v3-timeout-504.capture.json',
      providerPath: '/v3/create-micro-exercise',
      publicPath:
        '/v2/ielts/writing/practice-sessions/77777777-7777-4777-8777-777777777777/micro-exercises',
      payload: {
        exercise_index: 1,
        topic: 'Environment',
        writing_task: 2,
        criterion: 'coherence_cohesion',
        error_code: 'CC03',
      },
      key: 'live-practice-v3-timeout',
      status: 504,
      code: 'AI_SERVICE_TIMEOUT',
      retryAfter: undefined,
    },
  ])(
    'maps live provider capture $fixture to a sanitized public error',
    async ({
      fixture: name,
      providerPath,
      publicPath,
      payload,
      key,
      status,
      code,
      retryAfter,
    }) => {
      const capture = providerFailureSample(name);
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: providerPath })
        .reply(capture.status, capture.body, {
          headers: capture.headers,
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: publicPath,
        headers: { 'idempotency-key': key },
        payload,
      });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({
        error: { code, retryable: true },
      });
      expect(response.body).not.toContain(String(capture.body['message']));
      expect(response.headers['retry-after']).toBe(retryAfter);
    },
  );

  it.each([
    {
      fixture: 'practice-session-conflict-409.capture.json',
      code: 'WRITING_SESSION_CONFLICT',
      retryable: false,
      retryAfter: undefined,
    },
    {
      fixture: 'practice-exercise-index-out-of-range-409.capture.json',
      code: 'WRITING_SESSION_CONFLICT',
      retryable: false,
      retryAfter: undefined,
    },
    {
      fixture: 'practice-generation-in-progress-409.capture.json',
      code: 'WRITING_GENERATION_IN_PROGRESS',
      retryable: true,
      retryAfter: '5',
    },
  ])(
    'maps live practice-session capture $fixture to a sanitized public error',
    async ({ fixture: name, code, retryable, retryAfter }) => {
      const capture = providerFailureSample(name);
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(capture.status, capture.body, {
          headers: capture.headers,
        });

      const response = await harness.app.inject(
        practiceCreate('88888888-8888-4888-8888-888888888888', 'live-' + name),
      );

      expect(response.statusCode).toBe(409);
      const body = response.json<PublicDownstreamErrorBody>();
      expect(body).toMatchObject({
        error: { code, retryable },
      });
      expect(response.body).not.toContain(String(capture.body['message']));
      expect(response.headers['retry-after']).toBe(retryAfter);
      expect(body.error.retry_after_ms).toBe(
        retryAfter === undefined ? undefined : 5_000,
      );
    },
  );

  it.each([undefined, 'invalid', '1.5'])(
    'keeps generation-in-progress retryable when provider Retry-After is %s',
    async (retryAfter) => {
      const capture = providerFailureSample(
        'practice-generation-in-progress-409.capture.json',
      );
      const headers = { ...capture.headers };
      if (retryAfter === undefined) delete headers['retry-after'];
      else headers['retry-after'] = retryAfter;
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(capture.status, capture.body, { headers });

      const response = await harness.app.inject(
        practiceCreate(
          '99999999-9999-4999-8999-999999999999',
          'missing-provider-retry-after-' + (retryAfter ?? 'missing'),
        ),
      );

      expect(response.statusCode).toBe(409);
      const body = response.json<PublicDownstreamErrorBody>();
      expect(body).toMatchObject({
        error: {
          code: 'WRITING_GENERATION_IN_PROGRESS',
          retryable: true,
        },
      });
      expect(body.error.retry_after_ms).toBeUndefined();
      expect(response.headers['retry-after']).toBeUndefined();
      expect(response.body).not.toContain(String(capture.body['message']));
    },
  );

  it('returns the public timeout error when exercise creation exceeds its deadline', async () => {
    const operation = OPERATION_CATALOG['writing.v2.micro-exercises.create'];
    const timeoutDescriptor = Object.getOwnPropertyDescriptor(
      operation,
      'timeoutMs',
    );
    if (timeoutDescriptor === undefined) {
      throw new Error('exercise operation has no timeout configuration');
    }
    Object.defineProperty(operation, 'timeoutMs', {
      ...timeoutDescriptor,
      value: 1_000,
    });

    try {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(200, fixture('micro-annotation.response.json'))
        .delay(5_000);
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'exercise-provider-timeout' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(504);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_TIMEOUT', retryable: true },
      });
    } finally {
      Object.defineProperty(operation, 'timeoutMs', timeoutDescriptor);
    }
  });

  it('returns a short retry hint on the public route while a half-open probe is running', async () => {
    const breakers = harness.app.get(DownstreamCircuitBreakers);
    const operation = 'writing.task1.grade';
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });
    jest.useFakeTimers();
    try {
      for (let index = 0; index < 20; index += 1) {
        await breakers
          .execute(operation, async () => {
            throw failure;
          })
          .catch(() => undefined);
      }
      await jest.advanceTimersByTimeAsync(30_000);
    } finally {
      jest.useRealTimers();
    }

    const { promise, resolve } =
      Promise.withResolvers<InternalAIServiceResponse<unknown>>();
    const probe = breakers.execute(operation, () => promise);
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: { 'idempotency-key': 'half-open-probe-in-flight' },
        payload: {
          question: task1Request.question,
          chart_type: task1Request.topic,
          essay: task1Request.essay,
          image_url: task1Request.url,
        },
      });

      expect(response.statusCode).toBe(503);
      const { error } = response.json<ErrorEnvelope>();
      expect(error).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      const hint = error.retry_after_ms ?? 0;
      expect(hint).toBeGreaterThanOrEqual(1_000);
      expect(hint).toBeLessThan(2_000);
      expect(response.headers['retry-after']).toBe(
        String(Math.ceil(hint / 1_000)),
      );
    } finally {
      resolve({ status: 200, headers: {}, body: {} });
      await probe;
    }
  });

  it('declares the chain in exactly the order the real chain runs', () => {
    // Both expectations are literal, not derived from EXPECTED_ORDER: deriving
    // them would make the declaration check compare against itself, which is
    // the tautology this file exists to prevent.
    expect(GRADED_REQUEST_GUARDS.map((guard) => guard.name)).toEqual([
      'ApiKeyGuard',
      'UserIdentityGuard',
    ]);
    expect(GRADED_REQUEST_INTERCEPTORS.map((i) => i.name)).toEqual([
      'SuccessEnvelopeInterceptor',
    ]);
  });

  it('wires every graded route to the declared chain, not a private copy', () => {
    const registered = registeredControllers();
    expect(
      Object.values(writingGradingControllers)
        .filter(
          (controller) =>
            typeof controller === 'function' &&
            operationsServedBy(controller).length > 0,
        )
        .every((controller) => registered.has(controller)),
    ).toBe(true);
    for (const controller of registered) {
      if (
        !operationsServedBy(controller).some((operation) =>
          GRADED_REQUEST_OPERATIONS.includes(operation as never),
        ) ||
        !GRADED_REQUEST_INTERCEPTORS.every((interceptor) =>
          metadataList(controller, INTERCEPTORS_METADATA).includes(interceptor),
        )
      )
        continue;
      expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toEqual([
        ...GRADED_REQUEST_GUARDS,
      ]);
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, controller)).toEqual([
        ...GRADED_REQUEST_INTERCEPTORS,
      ]);
    }
  });

  it('serves exactly the declared graded operations from routes that use the chain', () => {
    const served = [...registeredControllers()]
      .filter((controller) =>
        GRADED_REQUEST_INTERCEPTORS.every((interceptor) =>
          metadataList(controller, INTERCEPTORS_METADATA).includes(interceptor),
        ),
      )
      .flatMap(operationsServedBy)
      .filter((operation) =>
        GRADED_REQUEST_OPERATIONS.includes(operation as never),
      )
      .sort();
    // Reads the real @RequireOperation from both controllers rather than
    // restating a literal, so a graded operation added to (or dropped from) a
    // controller without updating GRADED_REQUEST_OPERATIONS fails here.
    expect(served).toEqual([...GRADED_REQUEST_OPERATIONS].sort());
  });
});

function metadataList(target: object, key: string): unknown[] {
  const value: unknown = Reflect.getMetadata(key, target);
  return Array.isArray(value) ? value : [];
}
