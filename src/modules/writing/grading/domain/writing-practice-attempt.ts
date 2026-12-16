/**
 * Server-side scoring of one objective practice attempt (#2413, ADR-0254
 * decisions 11 and 12). The retained exercise snapshot is the only authority:
 * its type, options and answer key decide validity and correctness, and a
 * question with no submitted answer stays in the denominator.
 *
 * The rules run against the shared grading vectors
 * (`src/contracts/writing/v2/practice-grading-vectors.v1.json`), which the
 * wispace-micro iframe runs too, so both implementations agree on what a
 * learner sees.
 */

/**
 * Submitted answers keyed by `questions_no` as a decimal string. Values are
 * the iframe's per-type shapes (a string, an array of option letters, or an
 * array of annotation spans); each scorer narrows its own.
 */
export type SubmittedAnswers = Readonly<
  Record<string, string | readonly string[] | readonly unknown[]>
>;

export type ObjectiveQuestionResult = 'correct' | 'incorrect' | 'unanswered';

export interface ObjectiveAttemptScore {
  readonly correctCount: number;
  readonly total: number;
  readonly questions: Readonly<Record<string, ObjectiveQuestionResult>>;
}

export type ObjectiveAttemptOutcome =
  | { readonly kind: 'scored'; readonly score: ObjectiveAttemptScore }
  | { readonly kind: 'invalid'; readonly path: string }
  /** The retained answer key cannot grade; a server-side contract failure. */
  | { readonly kind: 'invalid_key'; readonly reason: string };

/**
 * The gap-filling comparison form (ADR-0254 decision 11): NFC, trim,
 * internal whitespace collapsed to one space, Unicode lowercasing. A
 * submitted answer is correct when its form equals any accepted alternative.
 */
export function normalizeGapFillingAnswer(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

type Evaluated =
  | { readonly ok: true; readonly result: ObjectiveQuestionResult }
  | { readonly ok: false };

interface QuestionRow {
  readonly no: number;
  readonly row: Readonly<Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function stringArrayField(
  row: Readonly<Record<string, unknown>>,
  field: string,
): string[] | undefined {
  const value = row[field];
  return isStringArray(value) ? value : undefined;
}

function recordField(
  row: Readonly<Record<string, unknown>>,
  field: string,
): Record<string, unknown> | undefined {
  const value = row[field];
  return isPlainRecord(value) ? value : undefined;
}

/** The letters naming options by position: `A` is `options[0]`. */
function optionLetters(count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    String.fromCharCode(65 + index),
  );
}

function questionRows(
  exercise: readonly unknown[],
): readonly QuestionRow[] | string {
  const rows: QuestionRow[] = [];
  const seen = new Set<number>();
  for (const value of exercise) {
    if (!isPlainRecord(value)) return 'an exercise item is not an object';
    const no = value['questions_no'];
    if (typeof no !== 'number' || !Number.isInteger(no) || no < 1) {
      return 'an exercise item has no positive integer questions_no';
    }
    if (seen.has(no)) return 'two exercise items share a questions_no';
    seen.add(no);
    rows.push({ no, row: value });
  }
  return rows;
}

/**
 * The finite-choice answer-key membership rule (#2229): a single-choice key
 * names a returned option letter, a multiple-choice key contains only
 * returned option letters, and a choose-from-list key equals one returned
 * option. Shared by the creation adapter, which refuses a provider response,
 * and the attempt scorer, which refuses an unusable retained key.
 */
export function finiteChoiceAnswerKeyError(
  type: string,
  options: unknown,
  correct: unknown,
): string | undefined {
  if (Array.isArray(options)) {
    if (
      type === 'choose_from_list' &&
      typeof correct === 'string' &&
      !options.includes(correct)
    ) {
      return 'choose-from-list answer key is not one of the returned options';
    }
    return undefined;
  }
  if (!isPlainRecord(options)) return undefined;
  if (typeof correct === 'string') {
    return Object.hasOwn(options, correct)
      ? undefined
      : 'single-choice answer key is not one of the returned option letters';
  }
  if (!Array.isArray(correct)) return undefined;
  for (const letter of correct) {
    if (typeof letter !== 'string' || !Object.hasOwn(options, letter)) {
      return 'multiple-choice answer key contains a letter that is not one of the returned options';
    }
  }
  return undefined;
}

function questionKeyError(
  type: string,
  no: number,
  row: Readonly<Record<string, unknown>>,
): string | undefined {
  switch (type) {
    case 'multiple_choice_single': {
      const options = recordField(row, 'options');
      const correct = row['correct'];
      if (options === undefined || Object.keys(options).length === 0) {
        return `question ${no} has no options`;
      }
      if (
        typeof correct !== 'string' ||
        finiteChoiceAnswerKeyError(type, options, correct) !== undefined
      ) {
        return `question ${no} has a single-choice answer key outside its options`;
      }
      return undefined;
    }
    case 'multiple_choice_multiple': {
      const options = recordField(row, 'options');
      const correct = row['correct'];
      if (options === undefined) return `question ${no} has no options`;
      if (
        !isStringArray(correct) ||
        correct.length === 0 ||
        correct.length > 4 ||
        new Set(correct).size !== correct.length ||
        finiteChoiceAnswerKeyError(type, options, correct) !== undefined
      ) {
        return `question ${no} has an invalid multiple-choice answer key`;
      }
      return undefined;
    }
    case 'choose_from_list': {
      const options = stringArrayField(row, 'options');
      const correct = row['correct'];
      if (options === undefined || options.length < 2) {
        return `question ${no} has no options`;
      }
      if (
        typeof correct !== 'string' ||
        finiteChoiceAnswerKeyError(type, options, correct) !== undefined
      ) {
        return `question ${no} has a choose-from-list answer key outside its options`;
      }
      return undefined;
    }
    case 'gap_filling':
      return stringArrayField(row, 'correct') === undefined
        ? `question ${no} has no accepted answers`
        : undefined;
    case 'annotation': {
      const text = row['text_for_annotation'];
      if (typeof text !== 'string') {
        return `question ${no} has no annotation text`;
      }
      return stringArrayField(row, 'correct') === undefined
        ? `question ${no} has no annotation answer key`
        : undefined;
    }
    case 'reorder': {
      const options = stringArrayField(row, 'options');
      const correct = row['correct'];
      if (options === undefined || options.length < 2) {
        return `question ${no} has no options`;
      }
      if (options.length > 26) {
        return `question ${no} has more options than single letters can name`;
      }
      const letters = optionLetters(options.length);
      const parts = typeof correct === 'string' ? correct.split('-') : [];
      if (
        parts.length !== letters.length ||
        new Set(parts).size !== parts.length ||
        !parts.every((part) => letters.includes(part))
      ) {
        return `question ${no} has an invalid reorder answer key`;
      }
      return undefined;
    }
    default:
      return 'the exercise type is not an objective type';
  }
}

/**
 * Returns why the retained answer key cannot grade, or `undefined`. Every
 * objective question is checked, not only the first.
 */
export function objectiveExerciseKeyError(
  type: string,
  exercise: readonly unknown[],
): string | undefined {
  const rows = questionRows(exercise);
  if (typeof rows === 'string') return rows;
  for (const { no, row } of rows) {
    const reason = questionKeyError(type, no, row);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function sortedAnswerKeys(answers: SubmittedAnswers): string[] {
  return Object.keys(answers).sort((left, right) => {
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    if (Number.isNaN(leftNumber) || Number.isNaN(rightNumber)) return 0;
    return leftNumber - rightNumber;
  });
}

/** Returns the field path of the first invalid entry, or `undefined`. */
function firstAnswerKeyError(
  known: ReadonlySet<number>,
  answers: SubmittedAnswers,
): string | undefined {
  for (const key of sortedAnswerKeys(answers)) {
    if (!/^[1-9]\d*$/.test(key) || !known.has(Number(key))) {
      return `answers.${key}`;
    }
  }
  return undefined;
}

function validLetterSelection(
  value: unknown,
  options: Readonly<Record<string, unknown>>,
): value is string[] {
  return (
    isStringArray(value) &&
    value.length >= 1 &&
    value.length <= 4 &&
    new Set(value).size === value.length &&
    value.every((letter) => Object.hasOwn(options, letter))
  );
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function evaluateAnnotation(
  row: Readonly<Record<string, unknown>>,
  answer: unknown,
): Evaluated {
  const text = row['text_for_annotation'];
  const key = stringArrayField(row, 'correct');
  if (typeof text !== 'string' || key === undefined) return { ok: false };
  if (!Array.isArray(answer)) return { ok: false };
  const spans: { readonly start: number; readonly end: number }[] = [];
  for (const span of answer) {
    if (!isPlainRecord(span)) return { ok: false };
    if (Object.keys(span).sort().join(',') !== 'end,start')
      return { ok: false };
    const { start, end } = span;
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end)
    ) {
      return { ok: false };
    }
    spans.push({ start, end });
  }
  for (const { start, end } of spans) {
    const splitsPair = (at: number): boolean =>
      at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at));
    if (start < 0 || start >= end || end > text.length) return { ok: false };
    if (splitsPair(start) || splitsPair(end)) return { ok: false };
  }
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (
      previous !== undefined &&
      current !== undefined &&
      current.start < previous.end
    ) {
      return { ok: false };
    }
  }
  const selected = spans
    .map(({ start, end }) => text.slice(start, end).trim())
    .sort();
  const expected = [...key].sort();
  const matches =
    selected.length === expected.length &&
    selected.every((value, index) => value === expected[index]);
  return { ok: true, result: matches ? 'correct' : 'incorrect' };
}

function evaluateReorder(
  row: Readonly<Record<string, unknown>>,
  answer: unknown,
): Evaluated {
  const options = stringArrayField(row, 'options');
  const key = row['correct'];
  if (options === undefined || typeof key !== 'string') return { ok: false };
  const letters = optionLetters(options.length);
  if (
    !isStringArray(answer) ||
    answer.length !== letters.length ||
    new Set(answer).size !== answer.length ||
    !answer.every((letter) => letters.includes(letter))
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    result: answer.join('-') === key ? 'correct' : 'incorrect',
  };
}

function evaluateAnswer(
  type: string,
  row: Readonly<Record<string, unknown>>,
  answer: unknown,
): Evaluated {
  switch (type) {
    case 'multiple_choice_single': {
      const options = recordField(row, 'options');
      if (
        options === undefined ||
        typeof answer !== 'string' ||
        !Object.hasOwn(options, answer)
      ) {
        return { ok: false };
      }
      return {
        ok: true,
        result: answer === row['correct'] ? 'correct' : 'incorrect',
      };
    }
    case 'multiple_choice_multiple': {
      const options = recordField(row, 'options');
      const key = stringArrayField(row, 'correct');
      if (options === undefined || key === undefined) return { ok: false };
      if (!validLetterSelection(answer, options)) return { ok: false };
      const sameSet =
        answer.length === key.length &&
        key.every((letter) => answer.includes(letter));
      return { ok: true, result: sameSet ? 'correct' : 'incorrect' };
    }
    case 'choose_from_list': {
      const options = stringArrayField(row, 'options');
      if (
        options === undefined ||
        typeof answer !== 'string' ||
        !options.includes(answer)
      ) {
        return { ok: false };
      }
      return {
        ok: true,
        result: answer === row['correct'] ? 'correct' : 'incorrect',
      };
    }
    case 'gap_filling': {
      const accepted = stringArrayField(row, 'correct');
      if (accepted === undefined || typeof answer !== 'string') {
        return { ok: false };
      }
      const normalized = normalizeGapFillingAnswer(answer);
      const matches = accepted.some(
        (alternative) => normalizeGapFillingAnswer(alternative) === normalized,
      );
      return { ok: true, result: matches ? 'correct' : 'incorrect' };
    }
    case 'annotation':
      return evaluateAnnotation(row, answer);
    case 'reorder':
      return evaluateReorder(row, answer);
    default:
      return { ok: false };
  }
}

/**
 * Validates and scores one objective attempt. The first violation is the
 * reported one: answer-key membership over every key first, then each
 * question's answer in stored order. A malformed retained key is reported
 * separately from a malformed submission, because the caller's response
 * differs: a contract failure versus `400 INVALID_REQUEST`.
 */
export function scoreObjectiveAttempt(
  type: string,
  exercise: readonly unknown[],
  answers: SubmittedAnswers,
): ObjectiveAttemptOutcome {
  const keyError = objectiveExerciseKeyError(type, exercise);
  if (keyError !== undefined) return { kind: 'invalid_key', reason: keyError };
  const rows = questionRows(exercise);
  /* v8 ignore next 3 -- the key check above already proved the rows are well formed. */
  if (typeof rows === 'string') {
    return { kind: 'invalid_key', reason: rows };
  }
  const known = new Set(rows.map(({ no }) => no));
  const keyPath = firstAnswerKeyError(known, answers);
  if (keyPath !== undefined) return { kind: 'invalid', path: keyPath };
  const questions: Record<string, ObjectiveQuestionResult> = {};
  for (const { no, row } of rows) {
    const answer = answers[String(no)];
    if (answer === undefined) {
      questions[String(no)] = 'unanswered';
      continue;
    }
    const evaluated = evaluateAnswer(type, row, answer);
    if (!evaluated.ok) return { kind: 'invalid', path: `answers.${no}` };
    questions[String(no)] = evaluated.result;
  }
  return {
    kind: 'scored',
    score: {
      correctCount: Object.values(questions).filter(
        (result) => result === 'correct',
      ).length,
      total: rows.length,
      questions,
    },
  };
}
