import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Value } from '@sinclair/typebox/value';

import {
  MICRO_EXERCISE_RESPONSE_SCHEMAS,
  type MicroExerciseType,
} from '@/contracts/writing/v2/exercises';
import {
  type ObjectiveAttemptOutcome,
  type ObjectiveExerciseType,
  type SubmittedAnswers,
  objectiveExerciseKeyError,
  scoreObjectiveAttempt,
} from '@/modules/writing/grading/domain/writing-practice-attempt';

// The vectors are the scoring contract shared with the wispace-micro iframe
// (ADR-0254 decisions 11, 12 and 17). #2413 runs the objective vectors through
// the real AIHUB domain scorer; the short_writing aggregate reference below
// stays until #2414 ships its stored-exercise grading.

type QuestionResult = 'correct' | 'incorrect' | 'unanswered';
type Item = Record<string, unknown> & { questions_no: number };

interface Attempt {
  name: string;
  answers: Record<string, unknown>;
  expect:
    | { error: string }
    | {
        correct_count: number;
        total: number;
        questions: Record<string, QuestionResult>;
      };
}

interface ObjectiveVector {
  type: ObjectiveExerciseType;
  data: { meta: { number_of_questions: number }; exercise: Item[] };
  attempts: Attempt[];
}

interface AggregateVector {
  name: string;
  questions: Record<string, number | 'missing_grade' | 'grade_failed'>;
  expect: {
    status: 'verified' | 'unverified';
    aggregate: number | null;
    reasons: Record<string, string>;
  };
}

interface InvalidKeyVector {
  name: string;
  type: ObjectiveExerciseType;
  exercise: Item[];
}

const VECTORS = JSON.parse(
  readFileSync(join(__dirname, 'practice-grading-vectors.v1.json'), 'utf8'),
) as {
  objective: ObjectiveVector[];
  invalid_keys: InvalidKeyVector[];
  valid_keys: InvalidKeyVector[];
  short_writing_aggregates: AggregateVector[];
};

function scoreAttempt(
  vector: ObjectiveVector,
  answers: Record<string, unknown>,
): Attempt['expect'] {
  const outcome: ObjectiveAttemptOutcome = scoreObjectiveAttempt(
    vector.type,
    vector.data.exercise,
    // The vector file is untyped JSON; the scorer narrows each value itself.
    answers as SubmittedAnswers,
  );
  if (outcome.kind === 'invalid') {
    return { error: `/${outcome.path.replaceAll('.', '/')}` };
  }
  if (outcome.kind === 'invalid_key') {
    throw new Error(`vector key is unusable: ${outcome.reason}`);
  }
  return {
    correct_count: outcome.score.correctCount,
    total: outcome.score.total,
    questions: outcome.score.questions,
  };
}

function aggregate(vector: AggregateVector): AggregateVector['expect'] {
  const reasons: Record<string, string> = {};
  const scores: number[] = [];
  for (const [no, grade] of Object.entries(vector.questions)) {
    if (typeof grade === 'number') scores.push(grade);
    else reasons[no] = grade;
  }
  if (Object.keys(reasons).length > 0) {
    return { status: 'unverified', aggregate: null, reasons };
  }
  // Integer scores over an integer count: tenths are exact in integer math,
  // so half-up rounding never meets a binary floating-point tie.
  const sum = scores.reduce((a, b) => a + b, 0);
  const tenths = Math.floor((sum * 20 + scores.length) / (2 * scores.length));
  return { status: 'verified', aggregate: tenths / 10, reasons };
}

describe('Writing practice grading vectors v1', () => {
  it('covers every objective type once', () => {
    expect(VECTORS.objective.map((v) => v.type).sort()).toEqual(
      Object.keys(MICRO_EXERCISE_RESPONSE_SCHEMAS)
        .filter((type) => type !== 'short_writing')
        .sort(),
    );
  });

  describe.each(VECTORS.objective)('$type', (vector) => {
    it('holds a snapshot the stored exercise schema accepts', () => {
      expect(
        Value.Check(
          MICRO_EXERCISE_RESPONSE_SCHEMAS[vector.type as MicroExerciseType],
          vector.data,
        ),
      ).toBe(true);
      expect(vector.data.meta.number_of_questions).toBe(
        vector.data.exercise.length,
      );
      expect(
        objectiveExerciseKeyError(vector.type, vector.data.exercise),
      ).toBeUndefined();
    });

    it.each(vector.attempts)('$name', ({ answers, expect: expected }) => {
      expect(scoreAttempt(vector, answers)).toEqual(expected);
    });
  });

  it.each(VECTORS.short_writing_aggregates)(
    'short_writing aggregate: $name',
    (vector) => {
      expect(aggregate(vector)).toEqual(vector.expect);
    },
  );

  it.each(VECTORS.invalid_keys)('invalid key: $name', (vector) => {
    expect(objectiveExerciseKeyError(vector.type, vector.exercise)).toEqual(
      expect.any(String),
    );
  });

  it.each(VECTORS.valid_keys)('valid key: $name', (vector) => {
    expect(
      objectiveExerciseKeyError(vector.type, vector.exercise),
    ).toBeUndefined();
  });
});
