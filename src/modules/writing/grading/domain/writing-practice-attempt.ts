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

export const OBJECTIVE_EXERCISE_TYPES = [
  'multiple_choice_single',
  'multiple_choice_multiple',
  'choose_from_list',
  'gap_filling',
  'annotation',
  'reorder',
] as const;

export type ObjectiveExerciseType = (typeof OBJECTIVE_EXERCISE_TYPES)[number];

export function isObjectiveExerciseType(
  value: unknown,
): value is ObjectiveExerciseType {
  return (OBJECTIVE_EXERCISE_TYPES as readonly unknown[]).includes(value);
}

/**
 * Submitted answers keyed by `questions_no` as a decimal string. Values are
 * the iframe's per-type shapes (a string, an array of option letters, or an
 * array of annotation spans); each scorer narrows its own.
 */
export type SubmittedAnswers = Readonly<
  Record<string, string | readonly unknown[]>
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
  /** The retained answer key cannot grade; a server-side data failure. */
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

/** One retained question, read once and judged by the type it was stored as. */
type ParsedQuestion =
  | {
      readonly type: 'multiple_choice_single';
      readonly no: number;
      readonly options: Record<string, unknown>;
      readonly correct: string;
    }
  | {
      readonly type: 'multiple_choice_multiple';
      readonly no: number;
      readonly options: Record<string, unknown>;
      readonly correct: string[];
    }
  | {
      readonly type: 'choose_from_list';
      readonly no: number;
      readonly options: string[];
      readonly correct: string;
    }
  | {
      readonly type: 'gap_filling';
      readonly no: number;
      readonly correct: string[];
    }
  | {
      readonly type: 'annotation';
      readonly no: number;
      readonly text: string;
      readonly correct: string[];
    }
  | {
      readonly type: 'reorder';
      readonly no: number;
      readonly options: string[];
      readonly correct: string;
    };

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

function occurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    // Overlapping occurrences count too: 'aa' occurs twice in 'aaa', and a
    // phrase is only unambiguous when it occurs exactly once.
    at = haystack.indexOf(needle, at + 1)
  ) {
    count += 1;
  }
  return count;
}

/**
 * The finite-choice answer-key membership rule (#2229): a single-choice key
 * names a returned option letter, a multiple-choice key contains only
 * returned option letters, and a choose-from-list key equals one returned
 * option. Shared by the creation adapter, which refuses a provider response,
 * and the attempt scorer, which refuses an unusable retained key.
 */
export function finiteChoiceAnswerKeyError(
  type: ObjectiveExerciseType,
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

function annotationKeyError(
  text: string,
  phrases: readonly string[],
): string | undefined {
  if (phrases.length === 0) return 'the annotation answer key is empty';
  if (new Set(phrases).size !== phrases.length) {
    return 'the annotation answer key repeats a phrase';
  }
  const spans: { readonly start: number; readonly end: number }[] = [];
  for (const phrase of phrases) {
    // Learner selections are trimmed, so a padded phrase can never match.
    if (phrase.length === 0 || phrase !== phrase.trim()) {
      return 'an annotation phrase is empty or has surrounding whitespace';
    }
    const at = text.indexOf(phrase);
    if (at === -1 || occurrences(text, phrase) !== 1) {
      return 'an annotation phrase is absent from the text or occurs more than once';
    }
    spans.push({ start: at, end: at + phrase.length });
  }
  spans.sort((left, right) => left.start - right.start);
  for (let index = 1; index < spans.length; index += 1) {
    const previous = spans[index - 1];
    const current = spans[index];
    // A phrase nested inside another would make its span ambiguous.
    if (
      previous !== undefined &&
      current !== undefined &&
      current.start < previous.end
    ) {
      return 'two annotation phrases overlap in the text';
    }
  }
  return undefined;
}

/**
 * Reads one stored question into the shape its type needs. A question that
 * cannot grade returns the reason instead, so the caller sees an unusable
 * retained key rather than a learner error.
 */
function parseQuestion(
  type: ObjectiveExerciseType,
  no: number,
  row: Readonly<Record<string, unknown>>,
): ParsedQuestion | string {
  switch (type) {
    case 'multiple_choice_single': {
      const options = recordField(row, 'options');
      const correct = row['correct'];
      if (options === undefined || Object.keys(options).length === 0) {
        return `question ${no} has no options`;
      }
      if (typeof correct !== 'string' || !Object.hasOwn(options, correct)) {
        return `question ${no} has a single-choice answer key outside its options`;
      }
      return { type, no, options, correct };
    }
    case 'multiple_choice_multiple': {
      const options = recordField(row, 'options');
      const correct = row['correct'];
      if (options === undefined) return `question ${no} has no options`;
      if (!validLetterSelection(correct, options)) {
        return `question ${no} has an invalid multiple-choice answer key`;
      }
      return { type, no, options, correct };
    }
    case 'choose_from_list': {
      const options = stringArrayField(row, 'options');
      const correct = row['correct'];
      if (options === undefined || options.length < 2) {
        return `question ${no} has no options`;
      }
      if (typeof correct !== 'string' || !options.includes(correct)) {
        return `question ${no} has a choose-from-list answer key outside its options`;
      }
      return { type, no, options, correct };
    }
    case 'gap_filling': {
      const correct = stringArrayField(row, 'correct');
      if (
        correct === undefined ||
        correct.length === 0 ||
        // A blank alternative would make an empty answer correct.
        correct.some(
          (alternative) => normalizeGapFillingAnswer(alternative) === '',
        )
      ) {
        return `question ${no} has no accepted answers`;
      }
      return { type, no, correct };
    }
    case 'annotation': {
      const text = row['text_for_annotation'];
      const correct = stringArrayField(row, 'correct');
      if (typeof text !== 'string') {
        return `question ${no} has no annotation text`;
      }
      if (correct === undefined) return `question ${no} has no annotation key`;
      const reason = annotationKeyError(text, correct);
      if (reason !== undefined) return `question ${no} ${reason}`;
      return { type, no, text, correct };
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
      if (
        typeof correct !== 'string' ||
        !isLetterPermutation(correct.split('-'), options.length)
      ) {
        return `question ${no} has an invalid reorder answer key`;
      }
      return { type, no, options, correct };
    }
  }
}

type ParsedExercise =
  | { readonly ok: true; readonly questions: readonly ParsedQuestion[] }
  | { readonly ok: false; readonly reason: string };

/** Every stored question, validated against its type, in stored order. */
function parseExercise(
  type: ObjectiveExerciseType,
  exercise: readonly unknown[],
): ParsedExercise {
  const questions: ParsedQuestion[] = [];
  const seen = new Set<number>();
  for (const value of exercise) {
    if (!isPlainRecord(value)) {
      return { ok: false, reason: 'an exercise item is not an object' };
    }
    const no = value['questions_no'];
    if (typeof no !== 'number' || !Number.isInteger(no) || no < 1) {
      return {
        ok: false,
        reason: 'an exercise item has no positive integer questions_no',
      };
    }
    if (seen.has(no)) {
      return { ok: false, reason: 'two exercise items share a questions_no' };
    }
    seen.add(no);
    const parsed = parseQuestion(type, no, value);
    if (typeof parsed === 'string') return { ok: false, reason: parsed };
    questions.push(parsed);
  }
  return { ok: true, questions };
}

/**
 * Returns why the retained answer key cannot grade, or `undefined`. Every
 * objective question is checked, not only the first.
 */
export function objectiveExerciseKeyError(
  type: unknown,
  exercise: readonly unknown[],
): string | undefined {
  if (!isObjectiveExerciseType(type)) {
    return 'the exercise type is not an objective type';
  }
  const parsed = parseExercise(type, exercise);
  return parsed.ok ? undefined : parsed.reason;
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

/** A permutation of the first `count` option letters. */
function isLetterPermutation(value: readonly string[], count: number): boolean {
  const letters = optionLetters(count);
  return (
    value.length === letters.length &&
    new Set(value).size === value.length &&
    value.every((letter) => letters.includes(letter))
  );
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function evaluateAnnotation(
  question: Extract<ParsedQuestion, { type: 'annotation' }>,
  answer: unknown,
): Evaluated {
  const { text, correct } = question;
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
  const expected = [...correct].sort();
  const matches =
    selected.length === expected.length &&
    selected.every((value, index) => value === expected[index]);
  return { ok: true, result: matches ? 'correct' : 'incorrect' };
}

function evaluateAnswer(question: ParsedQuestion, answer: unknown): Evaluated {
  switch (question.type) {
    case 'multiple_choice_single':
      if (
        typeof answer !== 'string' ||
        !Object.hasOwn(question.options, answer)
      ) {
        return { ok: false };
      }
      return {
        ok: true,
        result: answer === question.correct ? 'correct' : 'incorrect',
      };
    case 'multiple_choice_multiple': {
      if (!validLetterSelection(answer, question.options)) return { ok: false };
      const key = question.correct;
      const sameSet =
        answer.length === key.length &&
        key.every((letter) => answer.includes(letter));
      return { ok: true, result: sameSet ? 'correct' : 'incorrect' };
    }
    case 'choose_from_list':
      if (typeof answer !== 'string' || !question.options.includes(answer)) {
        return { ok: false };
      }
      return {
        ok: true,
        result: answer === question.correct ? 'correct' : 'incorrect',
      };
    case 'gap_filling': {
      if (typeof answer !== 'string') return { ok: false };
      const normalized = normalizeGapFillingAnswer(answer);
      const matches = question.correct.some(
        (alternative) => normalizeGapFillingAnswer(alternative) === normalized,
      );
      return { ok: true, result: matches ? 'correct' : 'incorrect' };
    }
    case 'annotation':
      return evaluateAnnotation(question, answer);
    case 'reorder': {
      if (
        !isStringArray(answer) ||
        !isLetterPermutation(answer, question.options.length)
      ) {
        return { ok: false };
      }
      return {
        ok: true,
        result: answer.join('-') === question.correct ? 'correct' : 'incorrect',
      };
    }
  }
}

/**
 * Validates and scores one objective attempt. The first violation is the
 * reported one: answer-key membership over every key first, then each
 * question's answer in stored order. A malformed retained key is reported
 * separately from a malformed submission, because the caller's response
 * differs: a server-side data failure versus `400 INVALID_REQUEST`.
 */
export function scoreObjectiveAttempt(
  type: ObjectiveExerciseType,
  exercise: readonly unknown[],
  answers: SubmittedAnswers,
): ObjectiveAttemptOutcome {
  const parsed = parseExercise(type, exercise);
  if (!parsed.ok) return { kind: 'invalid_key', reason: parsed.reason };
  const known = new Set(parsed.questions.map(({ no }) => no));
  const keyPath = firstAnswerKeyError(known, answers);
  if (keyPath !== undefined) return { kind: 'invalid', path: keyPath };
  const questions: Record<string, ObjectiveQuestionResult> = {};
  for (const question of parsed.questions) {
    const answer = answers[String(question.no)];
    if (answer === undefined) {
      questions[String(question.no)] = 'unanswered';
      continue;
    }
    const evaluated = evaluateAnswer(question, answer);
    if (!evaluated.ok)
      return { kind: 'invalid', path: `answers.${question.no}` };
    questions[String(question.no)] = evaluated.result;
  }
  return {
    kind: 'scored',
    score: {
      correctCount: Object.values(questions).filter(
        (result) => result === 'correct',
      ).length,
      total: parsed.questions.length,
      questions,
    },
  };
}
