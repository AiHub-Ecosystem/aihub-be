import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SubmittedAnswers } from '@/modules/writing/grading/domain/writing-practice-attempt';

// The shared objective grading vectors (ADR-0254 decisions 11, 12 and 17),
// read from the contract folder so the domain spec, the contract spec and the
// HTTP spec all run the same file the wispace-micro iframe runs.

export type QuestionResult = 'correct' | 'incorrect' | 'unanswered';

export interface VectorAttempt {
  readonly name: string;
  readonly answers: SubmittedAnswers;
  readonly expect:
    | { readonly error: string }
    | {
        readonly correct_count: number;
        readonly total: number;
        readonly questions: Record<string, QuestionResult>;
      };
}

export interface ObjectiveVector {
  readonly type: string;
  readonly data: {
    readonly meta: Record<string, unknown> & { number_of_questions: number };
    readonly exercise: (Record<string, unknown> & { questions_no: number })[];
  };
  readonly attempts: readonly VectorAttempt[];
}

const VECTORS: { objective: readonly ObjectiveVector[] } = JSON.parse(
  readFileSync(
    join(
      process.cwd(),
      'src/contracts/writing/v2/practice-grading-vectors.v1.json',
    ),
    'utf8',
  ),
) as { objective: readonly ObjectiveVector[] };

export const OBJECTIVE_VECTORS: readonly ObjectiveVector[] = VECTORS.objective;

export function objectiveVector(type: string): ObjectiveVector {
  const vector = OBJECTIVE_VECTORS.find((candidate) => candidate.type === type);
  if (vector === undefined) throw new Error(`no grading vector for ${type}`);
  return vector;
}

/** The first attempt the vectors expect to score (no validation error). */
export function scoredAttempt(vector: ObjectiveVector): VectorAttempt {
  const attempt = vector.attempts.find(
    (candidate) => !('error' in candidate.expect),
  );
  if (attempt === undefined)
    throw new Error(`no scored attempt for ${vector.type}`);
  return attempt;
}
