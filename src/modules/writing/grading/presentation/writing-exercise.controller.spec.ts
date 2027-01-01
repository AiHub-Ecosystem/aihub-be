import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import type { ErrorCode as AppErrorCode } from '@/common/errors/error-code';
import {
  type GradedPipelineContext,
  type GradedPipelineEnginePort,
  createGradedPipelineContext,
} from '@/modules/gateway/public/graded-pipeline';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { RecordWritingPracticeGrade } from '@/modules/writing/grading/application/record-writing-practice-grade';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import {
  fixture,
  longWritingExerciseRequest,
  microGradeRequest,
} from '../../../../../test/support/gateway/graded-request-chain.spec-support';
import { WritingExerciseController } from './writing-exercise.controller';

jest.mock('../../../gateway/public/graded-pipeline', () => ({
  GRADED_PIPELINE_ENGINE: Symbol('GRADED_PIPELINE_ENGINE'),
  createGradedPipelineContext: jest.fn(),
}));

function controllerWithDispatch(providerFailure?: {
  readonly code: string;
  readonly retryable: boolean;
  readonly malformedResult?: boolean;
  readonly failedOutcome?: boolean;
  readonly failures?: number;
}) {
  const calls: { operation: string; input: unknown }[] = [];
  let attempts = 0;
  const execute = async <K extends OperationId>(
    context: GradedPipelineContext<K>,
  ) => {
    const { input } = await context.prepareInput(new AbortController().signal);
    calls.push({ operation: context.operation, input });
    attempts += 1;
    if (
      providerFailure !== undefined &&
      providerFailure.malformedResult !== true &&
      providerFailure.failedOutcome !== true &&
      attempts <= (providerFailure.failures ?? 1)
    ) {
      throw new AppError({
        code:
          attempts === 1
            ? (providerFailure.code as AppErrorCode)
            : 'AI_SERVICE_CONTRACT_VIOLATION',
        message: 'provider failed',
        retryable: providerFailure.retryable,
      });
    }
    const hooks = context.resultHooksFor?.(input);
    const result: Record<string, unknown> = {
      operation: context.operation,
      downstreamMs: 1,
      data:
        providerFailure?.malformedResult === true
          ? { grade_id: 'grade_1' }
          : context.operation === 'writing.v2.long-writing-exercises.create'
            ? fixture('longwriting.response.json')['data']
            : context.operation ===
                'writing.v2.standalone-micro-exercises.create'
              ? fixture('micro-gap_filling.response.json')['data']
              : {
                  grade_id: 'grade_1',
                  exercise_id: 'exercise_1',
                  question_no: 1,
                  score: 8,
                  feedback: 'Clear answer.',
                  created_at: '2026-12-16T00:00:00.000Z',
                  answer_sha256: 'ab'.repeat(32),
                  outcome:
                    providerFailure?.failedOutcome === true
                      ? 'failed'
                      : 'succeeded',
                },
    };
    await hooks?.beforeResultStored?.(result as never);
    const written = await hooks?.completionWrite?.(result)?.(
      undefined,
      'reservation-1',
    );
    return (written ?? result) as never;
  };
  const engine = { execute } as unknown as GradedPipelineEnginePort;
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  const grades = new InMemoryWritingPracticeGradeRepository();
  return {
    controller: new WritingExerciseController(
      engine,
      new WritingPracticeExerciseSnapshots(exercises),
      new RecordWritingPracticeGrade(
        grades,
        new WritingPracticeExerciseSnapshots(exercises),
      ),
    ),
    calls,
    exercises,
    grades,
  };
}

const owner = {
  environment: 'sandbox' as const,
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};

function seedShortWritingExercise(
  exercises: InMemoryWritingPracticeExerciseRepository,
): string {
  const exerciseId = '44444444-4444-4444-8444-444444444444';
  exercises.insert({
    ...owner,
    exerciseId,
    sessionId: '11111111-1111-4111-8111-111111111111',
    exerciseIndex: 1,
    meta: { type: 'short_writing', instruction: 'Rewrite.' },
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
    plannedTypes: ['short_writing'],
  });
  return exerciseId;
}

const request = {
  aihubAuth: {
    environment: 'sandbox' as const,
    organizationId: 'org_acme',
    apiKeyId: 'key_1',
    scopes: ['writing.exercise'],
    rateLimitRpm: 60,
    maxConcurrent: 2,
    monthlyRequestQuota: null,
    hardStopOnQuota: false,
    allowedEnvironments: ['sandbox'],
  },
  aihubIdentity: { userId: 'learner_42' },
  headers: { 'idempotency-key': 'grade-key-1' },
} as unknown as AuthenticatedRequest;
const reply = { header: jest.fn() } as never;

beforeEach(() => {
  jest.mocked(createGradedPipelineContext).mockImplementation(((
    _request,
    _reply,
    operation,
    prepareInput,
    _onDispatchResult,
    resultHooksFor,
  ) => ({
    operation,
    prepareInput,
    ...(resultHooksFor === undefined ? {} : { resultHooksFor }),
  })) as typeof createGradedPipelineContext);
});

describe('WritingExerciseController', () => {
  it('validates and dispatches micro exercise creation', async () => {
    const { controller, calls } = controllerWithDispatch();
    const body = {
      topic: 'education',
      writing_task: 2,
      criterion: 'grammatical_range_accuracy',
      error_code: 'GRA01',
      prompt: 'Use the target form.',
      question_type: 'grammar',
      comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
    };

    await controller.createMicro(request, body, reply);

    expect(calls).toEqual([
      {
        operation: 'writing.v2.micro-exercises.create',
        input: body,
      },
    ]);
  });

  it('retains a typed standalone micro exercise before returning it', async () => {
    const { controller, calls, exercises } = controllerWithDispatch();
    const body = {
      topic: 'education',
      writing_task: 2,
      criterion: 'grammatical_range_accuracy',
      error_code: 'GRA01',
      prompt: 'Use the target form.',
      question_type: 'grammar',
      comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
      exercise_type: 'gap_filling',
    };

    const result = await controller.createRetainedStandaloneMicro(
      request,
      body,
      reply,
    );

    expect(calls).toEqual([
      {
        operation: 'writing.v2.standalone-micro-exercises.create',
        input: body,
      },
    ]);
    const exerciseId = result.data.meta.exercise_id;
    if (typeof exerciseId !== 'string') throw new Error('exercise_id missing');
    expect(exerciseId).toMatch(/^[0-9a-f-]{36}$/);
    expect(exercises.snapshotById(exerciseId)).toMatchObject({
      exerciseId,
      plannedTypes: [],
    });
  });

  it('rejects a criterion that does not apply to the selected task', async () => {
    const { controller, calls } = controllerWithDispatch();

    await expect(
      controller.createMicro(
        request,
        {
          topic: 'education',
          writing_task: 2,
          criterion: 'task_achievement',
          error_code: 'TA01',
          prompt: 'Use the target form.',
          question_type: 'grammar',
          comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
        },
        reply,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls).toEqual([]);
  });

  it('validates long-writing errors and keeps user answers behind the grade operation', async () => {
    const { controller, calls } = controllerWithDispatch();

    await controller.createLongWriting(
      request,
      longWritingExerciseRequest,
      reply,
    );
    await controller.gradeMicro(request, microGradeRequest, reply);

    expect(calls.map(({ operation }) => operation)).toEqual([
      'writing.v2.long-writing-exercises.create',
      'writing.v2.micro-exercises.grade',
    ]);
  });

  it('rejects a private question image before grading', async () => {
    const { controller, calls } = controllerWithDispatch();

    await expect(
      controller.gradeMicro(
        request,
        {
          exercise_type: 'short_writing',
          instruction: 'Write one sentence.',
          question_no: 1,
          question_text: 'Use a conjunction.',
          question_image: 'https://127.0.0.1/chart.png',
          hint: [],
          sample_answer: 'I stayed home because it rained.',
          ai_grading_rubric: 'Uses a correct conjunction.',
          user_answer: 'I stayed home because it rained.',
        },
        reply,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls).toEqual([]);
  });

  it('maps a stored short-writing question without accepting client content', async () => {
    const { controller, calls, exercises, grades } = controllerWithDispatch();
    const owner = {
      environment: 'sandbox' as const,
      organizationId: 'org_acme',
      endUserId: 'learner_42',
    };
    const exerciseId = '55555555-5555-4555-8555-555555555555';
    exercises.insert({
      ...owner,
      exerciseId,
      sessionId: '11111111-1111-4111-8111-111111111111',
      exerciseIndex: 1,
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
      plannedTypes: ['short_writing'],
    });

    await controller.gradeStored(
      request,
      { exercise_id: exerciseId },
      {
        question_no: 1,
        user_answer: 'Forests play a vital role.',
      },
      reply,
    );

    expect(calls[0]).toMatchObject({
      operation: 'writing.practiceExercises.grades.create',
      input: {
        exercise_id: exerciseId,
        question_no: 1,
        user_answer: 'Forests play a vital role.',
        grade_request: {
          exercise_type: 'short_writing',
          instruction: 'Rewrite the sentence.',
          question_text: 'Forests are important.',
          sample_answer: 'Forests play a vital role.',
          ai_grading_rubric: 'Reward accurate collocation.',
        },
      },
    });
    expect(grades.gradeCount).toBe(1);
  });

  it('records a failed grade with safe evidence when the provider fails', async () => {
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
    const exerciseId = seedShortWritingExercise(exercises);

    await expect(
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      ),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });

    expect(grades.gradeCount).toBe(1);
  });

  it('succeeds on the same key after a failed grade', async () => {
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'AI_SERVICE_TIMEOUT',
      retryable: true,
    });
    const exerciseId = seedShortWritingExercise(exercises);
    const call = () =>
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      );

    await expect(call()).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
    await expect(call()).resolves.toMatchObject({
      operation: 'writing.practiceExercises.grades.create',
    });
    expect(grades.gradeCount).toBe(2);
  });

  it('keeps both failed grades when one key fails twice with different errors', async () => {
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'AI_SERVICE_TIMEOUT',
      retryable: true,
      failures: 2,
    });
    const exerciseId = seedShortWritingExercise(exercises);
    const call = () =>
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      );

    await expect(call()).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
    await expect(call()).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
    });
    expect(grades.gradeCount).toBe(2);
  });

  it('refuses a malformed 200 grade response and records no grade', async () => {
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      malformedResult: true,
    });
    const exerciseId = seedShortWritingExercise(exercises);

    await expect(
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      ),
      // The malformed 200 reaches requireStoredGradeResult, which refuses it
      // before anything is written.
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(grades.gradeCount).toBe(0);
  });

  it('refuses a 200 grade body whose outcome is not succeeded', async () => {
    // Defensive only: the adapter always returns 'succeeded', so this guards a
    // malformed 200 body; it is not evidence for d15's provider soft fail.
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
      failedOutcome: true,
    });
    const exerciseId = seedShortWritingExercise(exercises);

    await expect(
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(grades.gradeCount).toBe(0);
  });

  it('records nothing for an error that never reached the provider', async () => {
    const { controller, exercises, grades } = controllerWithDispatch({
      code: 'IDEMPOTENCY_CONFLICT',
      retryable: true,
    });
    const exerciseId = seedShortWritingExercise(exercises);

    await expect(
      controller.gradeStored(
        request,
        { exercise_id: exerciseId },
        { question_no: 1, user_answer: 'Forests matter.' },
        reply,
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(grades.gradeCount).toBe(0);
  });
});
