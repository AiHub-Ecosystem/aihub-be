import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isRecord } from '@/common/is-record';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { CreateMicroExerciseRequest } from '@/contracts/writing/v2/exercises';
import {
  createLongWritingExerciseAdapter,
  createMicroExerciseAdapter,
  gradeMicroExerciseAdapter,
} from '@/downstream/writing/writing-micro-exercises.adapters';

export function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      resolve(process.cwd(), `test/fixtures/ai-writing/${name}`),
      'utf8',
    ),
  );
}

export function fixtureRecord(name: string): Record<string, unknown> {
  const parsed = fixture(name);
  if (!isRecord(parsed)) {
    throw new Error('fixture is not an object');
  }
  return parsed;
}

export function responseWithAnswerKey(
  name: string,
  rowIndex: number,
  key: unknown,
): Record<string, unknown> {
  const response = fixtureRecord(name);
  const data = response['data'] as Record<string, unknown>;
  const rows = data['exercise'] as Record<string, unknown>[];
  const row = rows[rowIndex];
  if (row === undefined) throw new Error('fixture row is missing');
  rows[rowIndex] = { ...row, correct: key };
  return response;
}

export type GradeCriticalField =
  | 'instruction'
  | 'question_text'
  | 'sample_answer'
  | 'ai_grading_rubric';

export function responseWithGradeCriticalField(
  name: string,
  rowIndex: number,
  field: GradeCriticalField,
  value: unknown,
): Record<string, unknown> {
  const response = fixtureRecord(name);
  const data = response['data'] as Record<string, unknown>;
  if (field === 'instruction') {
    data['meta'] = {
      ...(data['meta'] as Record<string, unknown>),
      instruction: value,
    };
    return response;
  }
  const rows = data['exercise'] as Record<string, unknown>[];
  const row = rows[rowIndex];
  if (row === undefined) throw new Error('fixture row is missing');
  rows[rowIndex] =
    field === 'question_text'
      ? { ...row, question_text: value }
      : {
          ...row,
          correct: {
            ...(row['correct'] as Record<string, unknown>),
            [field]: value,
          },
        };
  return response;
}

export interface CapturedReference {
  readonly question: {
    readonly prompt: string;
    readonly image: string | null;
    readonly question_type: string;
  };
  readonly comments: readonly {
    readonly quote: string;
    readonly explanation: string;
  }[];
}

export interface CapturedMicroRequest {
  readonly topic: string;
  readonly writing_task: 1 | 2;
  readonly criterion: string;
  readonly error_code: string;
  readonly exercise_type: string;
  readonly references: readonly CapturedReference[];
}

export function microInput(name: string): CreateMicroExerciseRequest {
  const captured = fixtureRecord(name) as unknown as CapturedMicroRequest;
  const reference = captured.references[0];
  if (reference === undefined) throw new Error('fixture has no reference');
  return {
    topic: captured.topic,
    writing_task: captured.writing_task,
    criterion:
      captured.criterion === 'grammar_range_accuracy'
        ? 'grammatical_range_accuracy'
        : (captured.criterion as CreateMicroExerciseRequest['criterion']),
    error_code: captured.error_code,
    exercise_type: captured.exercise_type as Exclude<
      CreateMicroExerciseRequest['exercise_type'],
      undefined
    >,
    prompt: reference.question.prompt,
    question_type: reference.question.question_type,
    image_url: reference.question.image,
    comments: reference.comments.map(({ quote, explanation }) => ({
      quote,
      explanation,
    })),
  };
}

export interface CapturedLongError {
  readonly criterion: string;
  readonly error_code: string;
  readonly error_no: number;
  readonly references: readonly CapturedReference[];
}

export interface CapturedLongRequest {
  readonly topic: string;
  readonly writing_task: 1 | 2;
  readonly errors: readonly CapturedLongError[];
}

export const context = createRequestContext({
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  receivedAt: new Date('2026-11-01T00:00:00.000Z'),
  deadlineMs: 45_000,
  organizationId: 'org_acme',
  apiKeyId: 'ak-dev',
  userId: 'learner_42',
  identityMode: 'signed_assertion',
  scopes: ['writing.exercise'],
});

export const IDENTITY_HEADERS = {
  'x-aihub-organization-id': 'org_acme',
  'x-aihub-user-id': 'learner_42',
  'x-aihub-user-identity-mode': 'signed_assertion',
};

export function providerResponse(name: string) {
  return {
    status: 200,
    headers: {},
    body: fixture(name),
  };
}

export function providerErrorSample(name: string) {
  const sample = fixtureRecord(name);
  if (typeof sample['status'] !== 'number' || !Object.hasOwn(sample, 'body')) {
    throw new Error('provider error sample is incomplete');
  }
  return { status: sample['status'], body: sample['body'] };
}

export const exerciseAdapters = [
  ['micro creation', createMicroExerciseAdapter],
  ['long-writing creation', createLongWritingExerciseAdapter],
  ['micro grading', gradeMicroExerciseAdapter],
] as const;
