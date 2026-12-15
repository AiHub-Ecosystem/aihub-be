export interface GapFillingQuestion {
  readonly questions_no: number;
  readonly correct: readonly string[];
}

export interface SubmittedAnswer {
  readonly question_no: number;
  readonly answer: string;
}

/**
 * The gap-filling comparison form (ADR-0254 decision 11): NFC, trim,
 * internal whitespace collapsed to one space, Unicode lowercasing. A
 * submitted answer is correct when its form equals any accepted alternative.
 */
export function normalizeGapFillingAnswer(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** Returns the field path of the first invalid entry, or `undefined`. */
export function gapFillingAnswerError(
  questions: readonly { readonly questions_no: number }[],
  submitted: readonly SubmittedAnswer[],
): string | undefined {
  const known = new Set(questions.map((question) => question.questions_no));
  const seen = new Set<number>();
  for (const [index, entry] of submitted.entries()) {
    if (seen.has(entry.question_no) || !known.has(entry.question_no)) {
      return `answers[${index}].question_no`;
    }
    seen.add(entry.question_no);
  }
  return undefined;
}

export function scoreGapFillingAttempt(
  questions: readonly GapFillingQuestion[],
  submitted: readonly SubmittedAnswer[],
): { readonly correctCount: number; readonly total: number } {
  const byQuestionNo = new Map(
    submitted.map((entry) => [entry.question_no, entry.answer]),
  );
  let correctCount = 0;
  for (const question of questions) {
    const answer = byQuestionNo.get(question.questions_no);
    if (answer === undefined) continue;
    const normalized = normalizeGapFillingAnswer(answer);
    if (
      question.correct.some(
        (alternative) => normalizeGapFillingAnswer(alternative) === normalized,
      )
    ) {
      correctCount += 1;
    }
  }
  return { correctCount, total: questions.length };
}
