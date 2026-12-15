export interface GapFillingQuestion {
  readonly questions_no: number;
  readonly correct: readonly string[];
}

/** Submitted answers keyed by `questions_no` as a decimal string. */
export type SubmittedAnswers = Readonly<Record<string, string>>;

/**
 * The gap-filling comparison form (ADR-0254 decision 11): NFC, trim,
 * internal whitespace collapsed to one space, Unicode lowercasing. A
 * submitted answer is correct when its form equals any accepted alternative.
 */
export function normalizeGapFillingAnswer(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function sortedKeys(answers: SubmittedAnswers): string[] {
  return Object.keys(answers).sort((left, right) => {
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    if (Number.isNaN(leftNumber) || Number.isNaN(rightNumber)) return 0;
    return leftNumber - rightNumber;
  });
}

/** Returns the field path of the first invalid entry, or `undefined`. */
export function gapFillingAnswerError(
  questions: readonly { readonly questions_no: number }[],
  answers: SubmittedAnswers,
): string | undefined {
  const known = new Set(questions.map((question) => question.questions_no));
  for (const key of sortedKeys(answers)) {
    if (!/^[1-9]\d*$/.test(key) || !known.has(Number(key))) {
      return `answers.${key}`;
    }
  }
  return undefined;
}

export function scoreGapFillingAttempt(
  questions: readonly GapFillingQuestion[],
  answers: SubmittedAnswers,
): { readonly correctCount: number; readonly total: number } {
  let correctCount = 0;
  for (const question of questions) {
    const answer = answers[String(question.questions_no)];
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
