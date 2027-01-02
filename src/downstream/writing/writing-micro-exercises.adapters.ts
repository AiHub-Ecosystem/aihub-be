import { createHash } from 'node:crypto';

import { type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { RequestContext } from '@/common/request-context/request-context';
import { MODEL_TEXT_MAX_LENGTH } from '@/contracts/model-text';
import {
  type LongWritingExerciseResponse,
  LongWritingExerciseResponseSchema,
  MICRO_EXERCISE_RESPONSE_SCHEMAS,
  MicroExerciseGradeResponseSchema,
  type MicroExerciseResponse,
  PlannedMicroExerciseTypesSchema,
} from '@/contracts/writing/v2/exercises';
import { contractViolation } from '@/downstream/contract-violation';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type {
  DownstreamErrorHint,
  DownstreamRequest,
} from '@/downstream/downstream.types';
import { requiredDownstreamIdentityHeaders } from '@/downstream/identity-headers';
import {
  assertTextWithinLimit,
  stripControlCharacters,
} from '@/downstream/model-text';
import {
  finiteChoiceAnswerKeyError,
  isObjectiveExerciseType,
  objectiveExerciseKeyError,
} from '@/modules/writing/public/grading-policy';

function jsonRequest(
  path: string,
  context: RequestContext,
  body: Record<string, unknown>,
): DownstreamRequest {
  return {
    method: 'POST',
    path,
    headers: requiredDownstreamIdentityHeaders(context),
    body,
    contentType: 'application/json',
  };
}

function providerCriterion(criterion: string): string {
  return criterion === 'grammatical_range_accuracy'
    ? 'grammar_range_accuracy'
    : criterion;
}

function providerReference(error: {
  readonly prompt: string;
  readonly question_type: string;
  readonly image_url?: string | null;
  readonly comments: readonly {
    readonly quote: string;
    readonly explanation: string;
  }[];
}) {
  return {
    question: {
      prompt: error.prompt,
      image: error.image_url ?? null,
      question_type: error.question_type,
    },
    comments: error.comments,
  };
}

function parseData<T extends TSchema>(schema: T, body: unknown): Static<T> {
  if (!isRecord(body) || body['success'] !== true || !isRecord(body['data'])) {
    throw contractViolation('response is missing a successful data object');
  }
  const data = Value.Clean(schema, stripControlCharacters(body['data']));
  if (!Value.Check(schema, data)) {
    const firstError = Value.Errors(schema, data).First();
    throw contractViolation(
      `response data does not match the captured shape at ${firstError?.path ?? '/'}`,
    );
  }
  // These public schemas publish no text limit, so the adapter holds it (#377).
  assertTextWithinLimit(data, MODEL_TEXT_MAX_LENGTH);
  return data;
}

function requireQuestionCount(data: {
  readonly meta: { readonly number_of_questions: number };
  readonly exercise: readonly unknown[];
}): void {
  if (data.meta.number_of_questions !== data.exercise.length) {
    throw contractViolation(
      'exercise count does not match meta.number_of_questions',
    );
  }
}

// #2229's membership check, run only by the general micro-exercise creation
// path. Practice-session exercises validate their whole key instead.
function requireFiniteChoiceAnswerKeys(data: MicroExerciseResponse): void {
  const type = data.meta.type;
  if (!isObjectiveExerciseType(type)) return;
  for (const item of data.exercise) {
    if (!('options' in item)) continue;
    const reason = finiteChoiceAnswerKeyError(type, item.options, item.correct);
    if (reason !== undefined) throw contractViolation(reason);
  }
}

/**
 * A practice-session exercise is retained and later re-graded from this key,
 * so an unusable key would make every attempt fail permanently. The provider
 * sent it: refuse it here instead of storing it.
 */
function requireUsablePracticeAnswerKey(data: MicroExerciseResponse): void {
  const type = data.meta.type;
  if (!isObjectiveExerciseType(type)) return;
  const reason = objectiveExerciseKeyError(type, data.exercise);
  if (reason !== undefined) throw contractViolation(reason);
}

function requireOpenWritingGradeText(data: {
  readonly meta: { readonly type: string; readonly instruction: string };
  readonly exercise: readonly {
    readonly question_text: string;
    readonly correct: unknown;
  }[];
}): void {
  if (data.meta.type !== 'short_writing' && data.meta.type !== 'long_writing')
    return;
  if (data.meta.instruction.length === 0) {
    throw contractViolation(
      'open-writing instruction is empty after sanitization',
    );
  }
  for (const item of data.exercise) {
    if (item.question_text.length === 0) {
      throw contractViolation(
        'open-writing question text is empty after sanitization',
      );
    }
    const correct = isRecord(item.correct) ? item.correct : undefined;
    if (
      typeof correct?.['sample_answer'] !== 'string' ||
      correct['sample_answer'].length === 0
    ) {
      throw contractViolation(
        'open-writing sample answer is empty after sanitization',
      );
    }
    if (
      typeof correct['ai_grading_rubric'] !== 'string' ||
      correct['ai_grading_rubric'].length === 0
    ) {
      throw contractViolation(
        'open-writing grading rubric is empty after sanitization',
      );
    }
  }
}

function parseMicroExerciseResponse(body: unknown): MicroExerciseResponse {
  const rawData = isRecord(body) ? body['data'] : undefined;
  const rawMeta = isRecord(rawData) ? rawData['meta'] : undefined;
  if (
    !isRecord(rawMeta) ||
    typeof rawMeta['type'] !== 'string' ||
    !Object.hasOwn(MICRO_EXERCISE_RESPONSE_SCHEMAS, rawMeta['type'])
  ) {
    throw contractViolation('response has an unknown micro exercise type');
  }
  const schema =
    MICRO_EXERCISE_RESPONSE_SCHEMAS[
      rawMeta['type'] as keyof typeof MICRO_EXERCISE_RESPONSE_SCHEMAS
    ];
  const data = parseData(schema, body);
  requireQuestionCount(data);
  requireOpenWritingGradeText(data);
  return data;
}

function parseLongWritingExerciseResponse(
  body: unknown,
): LongWritingExerciseResponse {
  const data = parseData(LongWritingExerciseResponseSchema, body);
  requireQuestionCount(data);
  requireOpenWritingGradeText(data);
  return data;
}

function parseWritingExerciseError(
  status: number,
  body: unknown,
): DownstreamErrorHint | undefined {
  if (status === 504) {
    return {
      code: 'AI_SERVICE_TIMEOUT',
      message: 'AI service request timed out',
      retryable: true,
    };
  }
  const code = isRecord(body) ? body['error_code'] : undefined;
  return (status === 400 && code === 'invalid_request') ||
    (status === 422 && code === 'image_unreadable')
    ? {
        code: 'INVALID_REQUEST',
        message: 'Writing exercise request was refused by the AI service',
        retryable: false,
      }
    : undefined;
}

export const createMicroExerciseAdapter: DownstreamAdapterFor<'writing.v2.micro-exercises.create'> =
  {
    operation: 'writing.v2.micro-exercises.create',
    downstream: 'ai-writing',

    buildRequest(input, context): DownstreamRequest {
      return jsonRequest(
        OPERATION_CATALOG['writing.v2.micro-exercises.create'].downstreamPath,
        context,
        {
          topic: input.topic,
          writing_task: input.writing_task,
          criterion: providerCriterion(input.criterion),
          error_code: input.error_code,
          ...(input.exercise_type == null
            ? {}
            : { exercise_type: input.exercise_type }),
          references: [providerReference(input)],
        },
      );
    },

    parseResponse: (response, input) => {
      const data = parseMicroExerciseResponse(response.body);
      requireFiniteChoiceAnswerKeys(data);
      // An explicit type is a selection; only an omitted or null one lets the
      // provider choose (#2184).
      if (
        input?.exercise_type != null &&
        data.meta.type !== input.exercise_type
      ) {
        throw contractViolation(
          'response exercise type does not match the explicitly requested type',
        );
      }
      return data;
    },
    parseError: parseWritingExerciseError,
  };

export const createRetainedStandaloneMicroExerciseAdapter: DownstreamAdapterFor<'writing.v2.standalone-micro-exercises.create'> =
  {
    operation: 'writing.v2.standalone-micro-exercises.create',
    downstream: 'ai-writing',
    buildRequest(input, context): DownstreamRequest {
      return {
        ...createMicroExerciseAdapter.buildRequest(input, context),
        path: OPERATION_CATALOG['writing.v2.standalone-micro-exercises.create']
          .downstreamPath,
      };
    },
    parseResponse(response, input) {
      const data = createMicroExerciseAdapter.parseResponse(response, input);
      requireUsablePracticeAnswerKey(data);
      return data;
    },
    parseError: parseWritingExerciseError,
  };

const SESSION_EXERCISE_CREATE =
  'writing.v2.practice-sessions.micro-exercises.create';

export const createPracticeSessionExerciseAdapter: DownstreamAdapterFor<'writing.v2.practice-sessions.micro-exercises.create'> =
  {
    operation: SESSION_EXERCISE_CREATE,
    downstream: 'ai-writing',

    buildRequest(input, context): DownstreamRequest {
      const { environment, organizationId, userId } = context;
      if (
        environment === undefined ||
        organizationId === undefined ||
        userId === undefined
      ) {
        throw internalError('Writing practice session context is incomplete');
      }
      const sessionId = createHash('sha256')
        .update(
          JSON.stringify([
            environment,
            organizationId,
            userId,
            input.session_id,
          ]),
        )
        .digest('hex');
      return jsonRequest(
        OPERATION_CATALOG[SESSION_EXERCISE_CREATE].downstreamPath,
        context,
        {
          session_id: sessionId,
          exercise_index: input.exercise_index,
          topic: input.topic,
          writing_task: input.writing_task,
          criterion: providerCriterion(input.criterion),
          error_code: input.error_code,
          references:
            input.reference === undefined
              ? []
              : [providerReference(input.reference)],
        },
      );
    },

    parseResponse({ body }, input) {
      const data = parseMicroExerciseResponse(body);
      requireUsablePracticeAnswerKey(data);
      const plan = isRecord(body) ? body['planned_types'] : undefined;
      if (!Value.Check(PlannedMicroExerciseTypesSchema, plan)) {
        throw contractViolation('response has an invalid micro-exercise plan');
      }
      if (input === undefined) {
        throw internalError(
          'Writing practice session adapter requires the requested exercise_index to parse a response',
        );
      }
      if (plan[input.exercise_index - 1] !== data.meta.type) {
        throw contractViolation(
          'response exercise type does not match the planned type at the requested exercise_index',
        );
      }
      return { ...data, planned_types: plan };
    },

    parseError(status, body) {
      const code = isRecord(body) ? body['error_code'] : undefined;
      if (status === 409 && code === 'conflict') {
        return {
          code: 'WRITING_SESSION_CONFLICT',
          message: 'Request conflicts with the Writing practice session',
          retryable: false,
        };
      }
      if (status === 409 && code === 'session_conflict') {
        return {
          code: 'WRITING_SESSION_CONFLICT',
          message: 'Request conflicts with the Writing practice session',
          retryable: false,
        };
      }
      if (status === 409 && code === 'exercise_index_out_of_range') {
        return {
          code: 'WRITING_SESSION_CONFLICT',
          message: 'Exercise index conflicts with the Writing practice session',
          retryable: false,
        };
      }
      if (status === 409 && code === 'generation_in_progress') {
        return {
          code: 'WRITING_GENERATION_IN_PROGRESS',
          message: 'Writing exercise generation is in progress',
          retryable: true,
        };
      }
      return parseWritingExerciseError(status, body);
    },
  };

export const createLongWritingExerciseAdapter: DownstreamAdapterFor<'writing.v2.long-writing-exercises.create'> =
  {
    operation: 'writing.v2.long-writing-exercises.create',
    downstream: 'ai-writing',

    buildRequest(input, context): DownstreamRequest {
      const identityHeaders = requiredDownstreamIdentityHeaders(context);
      const providerKey = context.idempotencyKey;
      const environment = context.environment;
      if (providerKey === undefined || environment === undefined) {
        throw internalError('Writing Long Writing replay scope is incomplete');
      }
      const scopedProviderKey = createHash('sha256')
        .update(
          JSON.stringify([
            environment,
            identityHeaders['x-aihub-organization-id'],
            identityHeaders['x-aihub-user-id'],
            providerKey,
          ]),
        )
        .digest('hex');
      const request = jsonRequest(
        OPERATION_CATALOG['writing.v2.long-writing-exercises.create']
          .downstreamPath,
        context,
        {
          topic: input.topic,
          writing_task: input.writing_task,
          errors: input.errors.map((error, index) => ({
            error_no: index + 1,
            criterion: providerCriterion(error.criterion),
            error_code: error.error_code,
            references: [providerReference(error)],
          })),
        },
      );
      return {
        ...request,
        headers: {
          ...identityHeaders,
          'idempotency-key': scopedProviderKey,
        },
      };
    },

    parseResponse: (response) =>
      parseLongWritingExerciseResponse(response.body),
    parseError(status, body) {
      const code = isRecord(body) ? body['error_code'] : undefined;
      if (status === 409 && code === 'generation_in_progress') {
        return {
          code: 'WRITING_GENERATION_IN_PROGRESS',
          message: 'Writing exercise generation is in progress',
          retryable: true,
        };
      }
      if (status === 409 && code === 'idempotency_conflict') {
        return {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key was used with a different request',
          retryable: false,
        };
      }
      return parseWritingExerciseError(status, body);
    },
  };

export const gradeMicroExerciseAdapter: DownstreamAdapterFor<'writing.v2.micro-exercises.grade'> =
  {
    operation: 'writing.v2.micro-exercises.grade',
    downstream: 'ai-writing',

    buildRequest(input, context): DownstreamRequest {
      const {
        instruction,
        question_no,
        question_text,
        question_image,
        hint,
        sample_answer,
        ai_grading_rubric,
        note,
        user_answer,
      } = input;
      return jsonRequest(
        OPERATION_CATALOG['writing.v2.micro-exercises.grade'].downstreamPath,
        context,
        {
          instruction,
          question_no,
          question_text,
          question_image,
          hint,
          sample_answer,
          ai_grading_rubric,
          note: note ?? null,
          user_answer,
        },
      );
    },

    parseResponse: (response) =>
      parseData(MicroExerciseGradeResponseSchema, response.body),
    parseError: parseWritingExerciseError,
  };

export const gradeStoredExerciseAdapter: DownstreamAdapterFor<'writing.practiceExercises.grades.create'> =
  {
    operation: 'writing.practiceExercises.grades.create',
    downstream: 'ai-writing',

    buildRequest(input, context): DownstreamRequest {
      return gradeMicroExerciseAdapter.buildRequest(
        input.grade_request,
        context,
      );
    },

    parseResponse(response, input) {
      const grade = parseData(MicroExerciseGradeResponseSchema, response.body);
      if (input === undefined) {
        throw internalError('stored exercise grade adapter requires input');
      }
      return {
        exercise_id: input.exercise_id,
        question_no: input.question_no,
        score: grade.score,
        feedback: grade.comment,
        // The completion write replaces this body with the stored grade
        // record, which carries the grade ID and the row's commit time.
        grade_id: '',
        created_at: '',
        answer_sha256: input.answer_sha256,
        outcome: 'succeeded' as const,
      };
    },
    parseError: parseWritingExerciseError,
  };
