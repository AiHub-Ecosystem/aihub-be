import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { WRITING_ESSAY_MAX_LENGTH } from '@/modules/writing/public/grading-policy';

import {
  EssaySchema,
  GradeTask1RequestSchema,
  GradeTask2RequestSchema,
} from './grading';
import {
  WritingV2GradeTask1RequestSchema,
  WritingV2GradeTask2RequestSchema,
} from './v2/grading';

const TASK1_GRADE = {
  question: 'Describe the chart',
  chart_type: 'Bar Chart',
  image_url: 'https://example.com/chart.png',
  essay: 'A long enough essay.',
};

describe('Writing contracts', () => {
  it('requires image_url for public Task1 grading and rejects downstream url', () => {
    expect(Value.Check(GradeTask1RequestSchema, TASK1_GRADE)).toBe(true);

    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        image_url: undefined,
        url: 'https://example.com/chart.png',
      }),
    ).toBe(false);
  });

  it('requires Task 1 image URLs to use HTTPS while accepting any public host', () => {
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        image_url: 'https://charts.customer.example/chart.png',
      }),
    ).toBe(true);
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        image_url: 'HTTPS://charts.customer.example/chart.png',
      }),
    ).toBe(true);
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        image_url: 'http://charts.customer.example/chart.png',
      }),
    ).toBe(false);
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        image_url: 'ftp://charts.customer.example/chart.png',
      }),
    ).toBe(false);
  });

  it('accepts chart types exactly as the downstream stores them', () => {
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        chart_type: 'Process Diagram',
      }),
    ).toBe(true);

    // Downstream lookup is case-sensitive; a lowercase value 500s there.
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        chart_type: 'bar chart',
      }),
    ).toBe(false);

    // `chart_type` is a chart type, never a subject.
    expect(
      Value.Check(GradeTask1RequestSchema, {
        ...TASK1_GRADE,
        chart_type: 'environment',
      }),
    ).toBe(false);
  });

  it('forbids image_url and chart_type on public Task2 grading', () => {
    const task2 = {
      question: 'Discuss remote work',
      topic: 'education',
      essay: 'A long enough essay.',
    };

    expect(Value.Check(GradeTask2RequestSchema, task2)).toBe(true);

    expect(
      Value.Check(GradeTask2RequestSchema, {
        ...task2,
        image_url: 'https://example.com/chart.png',
      }),
    ).toBe(false);

    expect(
      Value.Check(GradeTask2RequestSchema, {
        ...task2,
        chart_type: 'Bar Chart',
      }),
    ).toBe(false);
  });

  it('accepts the optional feedback language on both grading operations', () => {
    expect(
      Value.Check(GradeTask1RequestSchema, { ...TASK1_GRADE, language: 'vi' }),
    ).toBe(true);

    // Downstream cannot produce English yet, so the enum stays closed.
    expect(
      Value.Check(GradeTask1RequestSchema, { ...TASK1_GRADE, language: 'en' }),
    ).toBe(false);
  });
});

// #847: a limit counts UTF-16 code units, the unit JavaScript's `length` uses.
// A character outside the Basic Multilingual Plane is one code point and two
// units, so it spends two of the limit.
const GRAPHEME = '😀';
const TASK2_GRADE = {
  question: 'Should schools provide more arts education?',
  topic: 'education',
  essay: 'A long enough essay.',
};
const TEXT_FIELDS = [
  ['Task 1 question', GradeTask1RequestSchema, TASK1_GRADE, 'question', 2_000],
  ['Task 1 essay', GradeTask1RequestSchema, TASK1_GRADE, 'essay', 20_000],
  ['Task 2 question', GradeTask2RequestSchema, TASK2_GRADE, 'question', 2_000],
  ['Task 2 topic', GradeTask2RequestSchema, TASK2_GRADE, 'topic', 200],
  ['Task 2 essay', GradeTask2RequestSchema, TASK2_GRADE, 'essay', 20_000],
] as const;

describe.each(TEXT_FIELDS)('%s length', (_name, schema, base, field, limit) => {
  it('counts UTF-16 code units, so a text at the limit in units is accepted', () => {
    const text = 'a'.repeat(limit - GRAPHEME.length) + GRAPHEME;

    expect(Value.Check(schema, { ...base, [field]: text })).toBe(true);
  });

  it('refuses a text under the limit in code points but over it in units', () => {
    const text = 'a'.repeat(limit - GRAPHEME.length + 1) + GRAPHEME;

    expect(Array.from(text).length).toBeLessThanOrEqual(limit);
    expect(text.length).toBeGreaterThan(limit);
    expect(Value.Check(schema, { ...base, [field]: text })).toBe(false);
  });

  it('states the unit in the published schema description', () => {
    const properties: Record<string, TSchema> = schema.properties;

    expect(properties[field]?.description).toMatch(/UTF-16 code units/);
  });
});

// #1980: one essay length ceiling behind both Writing majors. All four
// request schemas must publish the same ceiling; /v2 only adds its word
// limit to the description, because only /v2 enforces it.
describe('one essay length ceiling for /v1 and /v2 (#1980)', () => {
  const ESSAY_FIELDS = [
    ['/v1 Task 1', GradeTask1RequestSchema, TASK1_GRADE, false],
    ['/v1 Task 2', GradeTask2RequestSchema, TASK2_GRADE, false],
    ['/v2 Task 1', WritingV2GradeTask1RequestSchema, TASK1_GRADE, true],
    ['/v2 Task 2', WritingV2GradeTask2RequestSchema, TASK2_GRADE, true],
  ] as const;

  it('is owned by Writing policy at the current 20,000 code units', () => {
    expect(WRITING_ESSAY_MAX_LENGTH).toBe(20_000);
  });

  it('builds every essay field from the one exported EssaySchema', () => {
    expect(EssaySchema()).toMatchObject({
      minLength: 1,
      maxLength: WRITING_ESSAY_MAX_LENGTH,
    });

    for (const [, schema] of ESSAY_FIELDS) {
      const essay = schema.properties.essay as {
        description?: string;
        maxLength?: number;
        minLength?: number;
      };

      expect(essay.minLength).toBe(1);
      expect(essay.maxLength).toBe(WRITING_ESSAY_MAX_LENGTH);
      expect(essay.maxLength).toBe(EssaySchema().maxLength);
    }
  });

  it('states the /v2 word limit only in the /v2 descriptions', () => {
    for (const [, schema, , statesWordLimit] of ESSAY_FIELDS) {
      const essay = schema.properties.essay as { description?: string };

      expect(essay.description).toContain('UTF-16 code units');
      expect(
        essay.description?.includes(
          'more than 1000 words, counted by whitespace',
        ) ?? false,
      ).toBe(statesWordLimit);
    }
  });

  it('accepts an essay at the ceiling and refuses one unit over, on both majors', () => {
    const atLimit = 'a'.repeat(WRITING_ESSAY_MAX_LENGTH);
    const overLimit = `${atLimit}a`;

    for (const [, schema, base] of ESSAY_FIELDS) {
      expect(Value.Check(schema, { ...base, essay: atLimit })).toBe(true);
      expect(Value.Check(schema, { ...base, essay: overLimit })).toBe(false);
    }
  });
});
