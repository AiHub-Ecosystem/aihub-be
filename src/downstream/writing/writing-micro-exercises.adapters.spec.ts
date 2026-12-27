import { isRecord } from '@/common/is-record';
import { type CreatePracticeSessionExerciseInput } from '@/contracts/writing/v2/exercises';
import {
  context,
  fixtureRecord,
  responseWithAnswerKey,
  responseWithGradeCriticalField,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import { createPracticeSessionExerciseAdapter } from './writing-micro-exercises.adapters';

function practiceInput(
  exercise_index: number,
): CreatePracticeSessionExerciseInput {
  return {
    session_id: '11111111-1111-4111-8111-111111111111',
    exercise_index,
    topic: 'Environment',
    writing_task: 2,
    criterion: 'coherence_cohesion',
    error_code: 'CC03',
  };
}

describe('createPracticeSessionExerciseAdapter', () => {
  it('keeps the provider session stable and isolates every owner and environment', () => {
    const input = {
      ...practiceInput(2),
      reference: {
        prompt: 'Connect the conclusions.',
        question_type: 'agree_disagree',
        comments: [{ quote: 'However,', explanation: 'Use a conclusion.' }],
      },
    } satisfies CreatePracticeSessionExerciseInput;
    const owner = { ...context, environment: 'production' as const };
    const first = createPracticeSessionExerciseAdapter.buildRequest(
      input,
      owner,
    );
    expect(isRecord(first.body) && first.body['session_id']).toMatch(
      /^[\da-f]{64}$/,
    );
    expect(first.body).toMatchObject({
      references: [
        {
          question: {
            prompt: input.reference.prompt,
            question_type: 'agree_disagree',
            image: null,
          },
          comments: input.reference.comments,
        },
      ],
    });
    expect(
      createPracticeSessionExerciseAdapter.buildRequest(input, owner),
    ).toEqual(first);

    const owners = [
      owner,
      { ...owner, organizationId: 'org_other' },
      { ...owner, userId: 'learner_43' },
      { ...owner, environment: 'sandbox' as const },
    ];
    const ids = owners.map((identity) => {
      const { body } = createPracticeSessionExerciseAdapter.buildRequest(
        input,
        identity,
      );
      return isRecord(body) ? body['session_id'] : undefined;
    });
    expect(new Set(ids).size).toBe(owners.length);
  });

  it('rejects a returned exercise whose type differs from the plan at the requested index', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    expect(() =>
      createPracticeSessionExerciseAdapter.parseResponse(
        { status: 200, headers: {}, body },
        practiceInput(1),
      ),
    ).toThrow('AI service returned an unexpected response shape');
  });

  it('rejects a returned exercise when the plan has no entry at the requested index', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    expect(() =>
      createPracticeSessionExerciseAdapter.parseResponse(
        { status: 200, headers: {}, body },
        practiceInput(4),
      ),
    ).toThrow('AI service returned an unexpected response shape');
  });

  it('accepts the captured exercise at its matching plan position', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    const result = createPracticeSessionExerciseAdapter.parseResponse(
      { status: 200, headers: {}, body },
      practiceInput(2),
    );
    expect(result.meta.type).toBe('gap_filling');
    expect(result.planned_types).toEqual([
      'choose_from_list',
      'gap_filling',
      'short_writing',
    ]);
  });

  it('accepts a consistent extended plan', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    const result = createPracticeSessionExerciseAdapter.parseResponse(
      {
        status: 200,
        headers: {},
        body: {
          ...body,
          planned_types: [
            'choose_from_list',
            'gap_filling',
            'short_writing',
            'gap_filling',
          ],
        },
      },
      practiceInput(4),
    );
    expect(result.meta.type).toBe('gap_filling');
    expect(result.planned_types).toHaveLength(4);
  });

  it('requires the requested index to parse a practice session response', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    expect(() =>
      createPracticeSessionExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body,
      }),
    ).toThrow(
      'Writing practice session adapter requires the requested exercise_index to parse a response',
    );
  });

  it.each([
    [
      'multiple_choice_single',
      'micro-multiple_choice_single.response.json',
      ['multiple_choice_single', 'gap_filling', 'short_writing'],
      1,
    ],
    [
      'multiple_choice_multiple',
      'micro-multiple_choice_multiple.response.json',
      ['choose_from_list', 'multiple_choice_multiple', 'short_writing'],
      2,
    ],
    [
      'choose_from_list',
      'micro-choose_from_list.response.json',
      ['gap_filling', 'short_writing', 'choose_from_list'],
      3,
    ],
  ] as const)(
    'accepts a captured %s exercise at its matching plan position',
    (type, name, plannedTypes, exerciseIndex) => {
      const result = createPracticeSessionExerciseAdapter.parseResponse(
        {
          status: 200,
          headers: {},
          body: {
            ...fixtureRecord(name),
            planned_types: plannedTypes,
          },
        },
        practiceInput(exerciseIndex),
      );
      expect(result.meta.type).toBe(type);
      expect(result.planned_types).toEqual(plannedTypes);
    },
  );

  it.each([
    [
      'micro-multiple_choice_single.response.json',
      ['multiple_choice_single', 'gap_filling', 'short_writing'],
      1,
      9,
      'E',
    ],
    [
      'micro-multiple_choice_multiple.response.json',
      ['choose_from_list', 'multiple_choice_multiple', 'short_writing'],
      2,
      0,
      ['A', 'E'],
    ],
    [
      'micro-choose_from_list.response.json',
      ['gap_filling', 'short_writing', 'choose_from_list'],
      3,
      9,
      'not-in-options',
    ],
  ] as const)(
    'rejects a practice %s answer key outside the returned options',
    (name, plannedTypes, exerciseIndex, rowIndex, key) => {
      expect(() =>
        createPracticeSessionExerciseAdapter.parseResponse(
          {
            status: 200,
            headers: {},
            body: {
              ...responseWithAnswerKey(name, rowIndex, key),
              planned_types: plannedTypes,
            },
          },
          practiceInput(exerciseIndex),
        ),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );

  it.each([
    ['instruction', 0, ''],
    ['question_text', 0, ''],
    ['question_text', 2, ''],
    ['sample_answer', 0, ''],
    ['ai_grading_rubric', 2, ''],
    ['ai_grading_rubric', 0, '\u0007\u200e'],
  ] as const)(
    'rejects a practice short-writing exercise with an empty grade-critical %s',
    (field, rowIndex, value) => {
      expect(() =>
        createPracticeSessionExerciseAdapter.parseResponse(
          {
            status: 200,
            headers: {},
            body: {
              ...responseWithGradeCriticalField(
                'micro-short_writing.response.json',
                rowIndex,
                field,
                value,
              ),
              planned_types: ['short_writing', 'gap_filling', 'reorder'],
            },
          },
          practiceInput(1),
        ),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );

  it.each([
    [
      'multiple_choice_single',
      'micro-multiple_choice_single.response.json',
      0,
      'E',
    ],
    [
      'multiple_choice_multiple',
      'micro-multiple_choice_multiple.response.json',
      0,
      [],
    ],
    [
      'choose_from_list',
      'micro-choose_from_list.response.json',
      0,
      'not-in-options',
    ],
    ['gap_filling', 'micro-gap_filling.response.json', 0, ['  ']],
    // Row 10's key phrase is a whole word once, so it is otherwise valid and
    // only the empty key makes this case fail.
    ['annotation', 'micro-annotation.response.json', 9, []],
    ['reorder', 'micro-reorder.response.json', 0, 'A-A'],
  ] as const)(
    'rejects an unusable %s answer key before storing the practice exercise',
    (type, name, rowIndex, key) => {
      expect(() =>
        createPracticeSessionExerciseAdapter.parseResponse(
          {
            status: 200,
            headers: {},
            body: {
              ...responseWithAnswerKey(name, rowIndex, key),
              planned_types: [type, 'gap_filling', 'short_writing'],
            },
          },
          practiceInput(1),
        ),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );

  it.each([
    ['multiple_choice_single', 'micro-multiple_choice_single.response.json'],
    [
      'multiple_choice_multiple',
      'micro-multiple_choice_multiple.response.json',
    ],
    ['choose_from_list', 'micro-choose_from_list.response.json'],
    ['gap_filling', 'micro-gap_filling.response.json'],
    ['annotation', 'micro-annotation.response.json'],
    ['reorder', 'micro-reorder.response.json'],
    ['gap_filling', 'micro-session-v3-gap-filling.response.json'],
  ] as const)(
    'accepts the unmodified captured %s practice response',
    (type, name) => {
      const body = fixtureRecord(name);
      const data = body['data'] as { meta: { type: string } };
      expect(data.meta.type).toBe(type);

      const result = createPracticeSessionExerciseAdapter.parseResponse(
        {
          status: 200,
          headers: {},
          body: {
            ...body,
            planned_types: [type, 'gap_filling', 'short_writing'],
          },
        },
        practiceInput(1),
      );

      expect(result).toMatchObject({ meta: { type } });
    },
  );

  it('rejects an unknown type in the plan', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    expect(() =>
      createPracticeSessionExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: {
          ...body,
          planned_types: ['gap_filling', 'unrecognized', 'short_writing'],
        },
      }),
    ).toThrow('AI service returned an unexpected response shape');
  });

  it.each([
    [
      'practice-session-conflict-409.capture.json',
      'WRITING_SESSION_CONFLICT',
      false,
    ],
    [
      'practice-exercise-index-out-of-range-409.capture.json',
      'WRITING_SESSION_CONFLICT',
      false,
    ],
    [
      'practice-generation-in-progress-409.capture.json',
      'WRITING_GENERATION_IN_PROGRESS',
      true,
    ],
  ] as const)(
    'maps captured provider error %s to the public error hint',
    (name, code, retryable) => {
      const capture = fixtureRecord(name);
      expect(
        createPracticeSessionExerciseAdapter.parseError?.(
          capture['status'] as number,
          capture['body'],
        ),
      ).toMatchObject({ code, retryable });
    },
  );

  it('keeps the legacy provider conflict mapping while environments roll forward', () => {
    expect(
      createPracticeSessionExerciseAdapter.parseError?.(409, {
        error_code: 'conflict',
      }),
    ).toMatchObject({
      code: 'WRITING_SESSION_CONFLICT',
      retryable: false,
    });
  });

  it('does not translate a provider 403 forbidden to NOT_FOUND', () => {
    expect(
      createPracticeSessionExerciseAdapter.parseError?.(403, {
        success: false,
        error_code: 'forbidden',
        message: 'AIHUB is not allowed from this source.',
      }),
    ).toBeUndefined();
  });
});
