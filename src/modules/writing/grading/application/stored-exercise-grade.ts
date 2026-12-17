import { invalidRequest } from '@/common/errors/invalid-request';
import { isRecord } from '@/common/is-record';
import type { GradeMicroExerciseRequest } from '@/contracts/writing/v2/exercises';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import {
  type GapFillingQuestion,
  SHORT_WRITING_ANSWER_MAX_LENGTH,
  type ShortWritingQuestion,
} from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export interface StoredExerciseGradeBody {
  readonly question_no: number;
  readonly user_answer: string;
}

export function isShortWritingQuestion(
  value: unknown,
): value is ShortWritingQuestion & { readonly explanation: string } {
  if (!isRecord(value) || !isRecord(value['correct'])) return false;
  return (
    Number.isInteger(value['questions_no']) &&
    typeof value['question_text'] === 'string' &&
    (typeof value['question_image'] === 'string' ||
      value['question_image'] === null) &&
    Array.isArray(value['hint']) &&
    value['hint'].every((hint) => typeof hint === 'string') &&
    typeof value['correct']['sample_answer'] === 'string' &&
    typeof value['correct']['ai_grading_rubric'] === 'string' &&
    (typeof value['correct']['note'] === 'string' ||
      value['correct']['note'] === null)
  );
}

export function isGapFillingQuestion(
  value: unknown,
): value is GapFillingQuestion {
  return (
    isRecord(value) &&
    Number.isInteger(value['questions_no']) &&
    Array.isArray(value['correct']) &&
    value['correct'].every((entry) => typeof entry === 'string')
  );
}

/**
 * Resolves a stored short-writing question into the existing micro-grade
 * request. Every content field comes from the immutable snapshot, so a
 * client can send only the question number and exact answer.
 */
export async function resolveStoredExerciseGradeInput(
  snapshots: WritingPracticeExerciseSnapshots,
  owner: WritingPracticeExerciseOwner,
  exerciseId: string,
  body: StoredExerciseGradeBody,
): Promise<GradeMicroExerciseRequest> {
  const snapshot = await snapshots.get(owner, exerciseId);
  if (snapshot.meta.type !== 'short_writing') {
    throw invalidRequest(
      undefined,
      { exercise_type: snapshot.meta.type },
      'stored exercise is not supported for Writing grading',
    );
  }
  const question = snapshot.exercise.find(
    (item) => isRecord(item) && item['questions_no'] === body.question_no,
  );
  if (!isShortWritingQuestion(question)) {
    throw invalidRequest(
      undefined,
      { question_no: 'must name a stored short-writing question' },
      'question_no',
    );
  }
  if (body.user_answer.length > SHORT_WRITING_ANSWER_MAX_LENGTH) {
    throw invalidRequest(
      undefined,
      {
        user_answer: `must be at most ${SHORT_WRITING_ANSWER_MAX_LENGTH} characters`,
      },
      'user_answer',
    );
  }
  const instruction = snapshot.meta.instruction;
  if (typeof instruction !== 'string' || instruction.length === 0) {
    throw invalidRequest(
      undefined,
      { instruction: 'stored instruction is missing' },
      'instruction',
    );
  }
  return {
    exercise_type: 'short_writing',
    instruction,
    question_no: question.questions_no,
    question_text: question.question_text,
    question_image: question.question_image,
    hint: [...question.hint],
    sample_answer: question.correct.sample_answer,
    ai_grading_rubric: question.correct.ai_grading_rubric,
    note: question.correct.note,
    user_answer: body.user_answer,
  };
}
