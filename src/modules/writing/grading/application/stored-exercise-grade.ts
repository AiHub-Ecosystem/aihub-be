import { invalidRequest } from '@/common/errors/invalid-request';
import { isRecord } from '@/common/is-record';
import type { GradeMicroExerciseRequest } from '@/contracts/writing/v2/exercises';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import {
  LONG_WRITING_ANSWER_MAX_LENGTH,
  SHORT_WRITING_ANSWER_MAX_LENGTH,
} from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export interface StoredExerciseGradeBody {
  readonly question_no: number;
  readonly user_answer: string;
}

interface WritingQuestion {
  readonly questions_no: number;
  readonly question_text: string;
  readonly question_image: string | null;
  readonly hint: readonly string[];
  readonly correct: {
    readonly sample_answer: string;
    readonly ai_grading_rubric: string;
    readonly note?: string | null;
  };
}

export function isWritingQuestion(value: unknown): value is WritingQuestion {
  if (!isRecord(value) || !isRecord(value['correct'])) return false;
  const correct = value['correct'];
  return (
    Number.isInteger(value['questions_no']) &&
    typeof value['question_text'] === 'string' &&
    (typeof value['question_image'] === 'string' ||
      value['question_image'] === null) &&
    Array.isArray(value['hint']) &&
    value['hint'].every((hint) => typeof hint === 'string') &&
    typeof correct['sample_answer'] === 'string' &&
    typeof correct['ai_grading_rubric'] === 'string' &&
    (!Object.hasOwn(correct, 'note') ||
      typeof correct['note'] === 'string' ||
      correct['note'] === null)
  );
}

/**
 * Resolves a retained Writing question into the existing micro-grade request.
 * Every content field comes from the immutable snapshot, so a client can send
 * only the question number and exact answer.
 */
export async function resolveStoredExerciseGradeInput(
  snapshots: WritingPracticeExerciseSnapshots,
  owner: WritingPracticeExerciseOwner,
  exerciseId: string,
  body: StoredExerciseGradeBody,
): Promise<GradeMicroExerciseRequest> {
  const snapshot = await snapshots.getForPractice(owner, exerciseId);
  const exerciseType = snapshot.meta['type'];
  if (exerciseType !== 'short_writing' && exerciseType !== 'long_writing') {
    throw invalidRequest(
      undefined,
      { exercise_type: snapshot.meta['type'] },
      'stored exercise is not supported for Writing grading',
    );
  }
  const question = snapshot.exercise.find(
    (item) => isRecord(item) && item['questions_no'] === body.question_no,
  );
  if (!isWritingQuestion(question)) {
    throw invalidRequest(
      undefined,
      { question_no: 'must name a stored Writing question' },
      'question_no',
    );
  }
  const answerLimit =
    exerciseType === 'long_writing'
      ? LONG_WRITING_ANSWER_MAX_LENGTH
      : SHORT_WRITING_ANSWER_MAX_LENGTH;
  if (body.user_answer.length > answerLimit) {
    throw invalidRequest(
      undefined,
      {
        user_answer: `must be at most ${answerLimit} characters`,
      },
      'user_answer',
    );
  }
  const instruction = snapshot.meta['instruction'];
  if (typeof instruction !== 'string' || instruction.length === 0) {
    throw invalidRequest(
      undefined,
      { instruction: 'stored instruction is missing' },
      'instruction',
    );
  }
  return {
    exercise_type: exerciseType,
    instruction,
    question_no: question.questions_no,
    question_text: question.question_text,
    question_image: question.question_image,
    hint: [...question.hint],
    sample_answer: question.correct.sample_answer,
    ai_grading_rubric: question.correct.ai_grading_rubric,
    note: question.correct.note ?? null,
    user_answer: body.user_answer,
  };
}
