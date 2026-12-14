import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Value } from '@sinclair/typebox/value';

import {
  MICRO_EXERCISE_RESPONSE_SCHEMAS,
  type MicroExerciseType,
} from '@/contracts/writing/v2/exercises';

// The vectors are the scoring contract shared with the wispace-micro iframe
// (ADR-0254 decisions 11, 12 and 17). Until #2413 and #2414 ship the domain
// scorers, the reference below runs them, so a vector that contradicts the
// ADR's rules fails here; those tickets then point the spec at the real code.

type QuestionResult = 'correct' | 'incorrect' | 'unanswered';
type ObjectiveType = Exclude<MicroExerciseType, 'short_writing'>;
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
  type: ObjectiveType;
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

const VECTORS = JSON.parse(
  readFileSync(join(__dirname, 'practice-grading-vectors.v1.json'), 'utf8'),
) as {
  objective: ObjectiveVector[];
  short_writing_aggregates: AggregateVector[];
};

const LETTERS = ['A', 'B', 'C', 'D'];

class InvalidAnswer extends Error {}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function normalizeGap(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function annotationTexts(text: string, answer: unknown): string[] {
  if (!Array.isArray(answer)) throw new InvalidAnswer();
  const spans = answer.map((span: unknown) => {
    if (typeof span !== 'object' || span === null) throw new InvalidAnswer();
    const keys = Object.keys(span).sort().join(',');
    const { start, end } = span as { start: unknown; end: unknown };
    if (
      keys !== 'end,start' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end)
    ) {
      throw new InvalidAnswer();
    }
    return { start: start as number, end: end as number };
  });
  for (const { start, end } of spans) {
    const splits = (at: number): boolean =>
      at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at));
    if (start < 0 || start >= end || end > text.length)
      throw new InvalidAnswer();
    if (splits(start) || splits(end)) throw new InvalidAnswer();
  }
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  sorted.forEach((span, i) => {
    const next = sorted[i + 1];
    if (next !== undefined && next.start < span.end) throw new InvalidAnswer();
  });
  return spans.map(({ start, end }) => text.slice(start, end).trim()).sort();
}

function isCorrect(type: ObjectiveType, item: Item, answer: unknown): boolean {
  switch (type) {
    case 'multiple_choice_single':
      if (typeof answer !== 'string' || !LETTERS.includes(answer)) {
        throw new InvalidAnswer();
      }
      return answer === item['correct'];
    case 'multiple_choice_multiple': {
      if (
        !isStringArray(answer) ||
        answer.length === 0 ||
        new Set(answer).size !== answer.length ||
        !answer.every((letter) => LETTERS.includes(letter))
      ) {
        throw new InvalidAnswer();
      }
      const key = item['correct'] as string[];
      return (
        answer.length === key.length && key.every((l) => answer.includes(l))
      );
    }
    case 'choose_from_list':
      if (
        typeof answer !== 'string' ||
        !(item['options'] as string[]).includes(answer)
      ) {
        throw new InvalidAnswer();
      }
      return answer === item['correct'];
    case 'gap_filling': {
      // One blank per question; the key lists its accepted alternatives.
      if (typeof answer !== 'string') throw new InvalidAnswer();
      return (item['correct'] as string[]).some(
        (alternative) => normalizeGap(alternative) === normalizeGap(answer),
      );
    }
    case 'annotation': {
      const selected = annotationTexts(
        item['text_for_annotation'] as string,
        answer,
      );
      const key = [...(item['correct'] as string[])].sort();
      return selected.join('\u0000') === key.join('\u0000');
    }
    case 'reorder': {
      const letters = (item['options'] as string[]).map((_, i) =>
        String.fromCharCode(65 + i),
      );
      if (
        !isStringArray(answer) ||
        answer.length !== letters.length ||
        new Set(answer).size !== answer.length ||
        !answer.every((letter) => letters.includes(letter))
      ) {
        throw new InvalidAnswer();
      }
      return answer.join('-') === item['correct'];
    }
  }
}

function scoreAttempt(
  vector: ObjectiveVector,
  answers: Record<string, unknown>,
): Attempt['expect'] {
  const items = new Map(
    vector.data.exercise.map((item) => [String(item.questions_no), item]),
  );
  for (const key of Object.keys(answers)) {
    if (!items.has(key)) return { error: `/answers/${key}` };
  }
  const questions: Record<string, QuestionResult> = {};
  for (const [no, item] of items) {
    if (!(no in answers)) {
      questions[no] = 'unanswered';
      continue;
    }
    try {
      questions[no] = isCorrect(vector.type, item, answers[no])
        ? 'correct'
        : 'incorrect';
    } catch (error) {
      if (error instanceof InvalidAnswer) return { error: `/answers/${no}` };
      throw error;
    }
  }
  return {
    correct_count: Object.values(questions).filter((q) => q === 'correct')
      .length,
    total: items.size,
    questions,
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
        Value.Check(MICRO_EXERCISE_RESPONSE_SCHEMAS[vector.type], vector.data),
      ).toBe(true);
      expect(vector.data.meta.number_of_questions).toBe(
        vector.data.exercise.length,
      );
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
});
