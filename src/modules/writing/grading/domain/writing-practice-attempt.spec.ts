import {
  type SubmittedAnswers,
  finiteChoiceAnswerKeyError,
  normalizeGapFillingAnswer,
  objectiveExerciseKeyError,
  scoreObjectiveAttempt,
} from './writing-practice-attempt';

describe('normalizeGapFillingAnswer', () => {
  it.each([
    ['  Increases  ', 'increases'],
    ['new    york', 'new york'],
    ['cafe\u0301', 'café'],
    ['\tNew York\n', 'new york'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeGapFillingAnswer(input)).toBe(expected);
  });
});

// One exercise per objective type. The grading vectors
// (practice-grading-vectors.spec.ts) pin the full correctness matrix; these
// pin the outcome kinds and the first-violation order.
const single = [
  { questions_no: 1, options: { A: 'is', B: 'are' }, correct: 'A' },
];
const multiple = [
  { questions_no: 1, options: { A: 'a', B: 'b', C: 'c' }, correct: ['A', 'C'] },
];
const choose = [{ questions_no: 1, options: ['one', 'two'], correct: 'two' }];
const gap = [
  { questions_no: 1, correct: ['increases'] },
  { questions_no: 2, correct: ['organise', 'organize'] },
];
const annotation = [
  {
    questions_no: 1,
    text_for_annotation: 'Sales 📈 was rising and profits was stable.',
    correct: ['was rising', 'was stable'],
  },
];
const reorder = [
  {
    questions_no: 1,
    options: ['first', 'second', 'third'],
    correct: 'B-A-C',
  },
  {
    questions_no: 2,
    options: ['one', 'two', 'three', 'four', 'five'],
    correct: 'C-A-E-B-D',
  },
];

describe('scoreObjectiveAttempt', () => {
  it.each([
    ['multiple_choice_single', single, { '1': 'A' }, 1],
    ['multiple_choice_single', single, { '1': 'B' }, 0],
    ['multiple_choice_multiple', multiple, { '1': ['C', 'A'] }, 1],
    ['multiple_choice_multiple', multiple, { '1': ['A'] }, 0],
    ['choose_from_list', choose, { '1': 'two' }, 1],
    ['choose_from_list', choose, { '1': 'one' }, 0],
    ['gap_filling', gap, { '1': ' INCREASES ', '2': 'organize' }, 2],
    ['gap_filling', gap, { '1': 'decrease' }, 0],
    [
      'annotation',
      annotation,
      {
        '1': [
          { start: 9, end: 19 },
          { start: 32, end: 42 },
        ],
      },
      1,
    ],
    ['annotation', annotation, { '1': [{ start: 9, end: 12 }] }, 0],
    ['reorder', reorder, { '1': ['B', 'A', 'C'] }, 1],
    ['reorder', reorder, { '1': ['A', 'B', 'C'] }, 0],
    ['reorder', reorder, { '2': ['C', 'A', 'E', 'B', 'D'] }, 1],
  ] as const)('scores %s', (type, exercise, answers, correctCount) => {
    const outcome = scoreObjectiveAttempt(type, exercise, answers);
    expect(outcome).toMatchObject({
      kind: 'scored',
      score: { correctCount, total: exercise.length },
    });
  });

  it('keeps unanswered questions in the denominator', () => {
    const outcome = scoreObjectiveAttempt('gap_filling', gap, {
      '1': 'increases',
    });
    expect(outcome).toEqual({
      kind: 'scored',
      score: {
        correctCount: 1,
        total: 2,
        questions: { '1': 'correct', '2': 'unanswered' },
      },
    });
  });

  it('counts an empty gap answer as answered and incorrect', () => {
    expect(
      scoreObjectiveAttempt('gap_filling', gap, { '1': '' }),
    ).toMatchObject({
      kind: 'scored',
      score: { correctCount: 0, questions: { '1': 'incorrect' } },
    });
  });

  it('reports the first answer violation with its path', () => {
    expect(
      scoreObjectiveAttempt('multiple_choice_single', single, {
        '1': 'A',
        '3': 'B',
      }),
    ).toEqual({ kind: 'invalid', path: 'answers.3' });
    expect(
      scoreObjectiveAttempt('multiple_choice_single', single, { '1': 'E' }),
    ).toEqual({ kind: 'invalid', path: 'answers.1' });
    expect(
      scoreObjectiveAttempt('multiple_choice_single', single, { '01': 'A' }),
    ).toEqual({ kind: 'invalid', path: 'answers.01' });
  });

  it.each([
    ['multiple_choice_single', single, { '1': 'a' }],
    ['multiple_choice_single', single, { '1': ['A'] }],
    ['multiple_choice_multiple', multiple, { '1': [] }],
    ['multiple_choice_multiple', multiple, { '1': ['A', 'A'] }],
    ['multiple_choice_multiple', multiple, { '1': 'A' }],
    ['choose_from_list', choose, { '1': 0 }],
    ['choose_from_list', choose, { '1': ' two' }],
    ['gap_filling', gap, { '1': ['increases'] }],
    ['gap_filling', gap, { '1': 3 }],
    ['annotation', annotation, { '1': [{ start: 9, end: 9 }] }],
    [
      'annotation',
      annotation,
      {
        '1': [
          { start: 9, end: 19 },
          { start: 15, end: 25 },
        ],
      },
    ],
    ['annotation', annotation, { '1': [{ start: 9.5, end: 19 }] }],
    ['annotation', annotation, { '1': [{ start: 9, end: 19, text: 'x' }] }],
    ['reorder', reorder, { '1': ['B', 'A'] }],
    ['reorder', reorder, { '1': ['B', 'A', 'A'] }],
    ['reorder', reorder, { '1': 'B-A-C' }],
    ['reorder', reorder, { '2': ['C', 'A', 'E', 'B', 'F'] }],
  ] as const)('rejects a malformed %s answer', (type, exercise, answers) => {
    const outcome = scoreObjectiveAttempt(
      type,
      exercise,
      answers as SubmittedAnswers,
    );
    if (outcome.kind !== 'invalid')
      throw new Error('expected an invalid answer');
    expect(outcome).toMatchObject({
      kind: 'invalid',
    });
    expect(outcome.path).toMatch(/^answers\.[12]$/);
  });

  it('reports an unusable retained key instead of scoring it', () => {
    expect(
      scoreObjectiveAttempt(
        'choose_from_list',
        [{ questions_no: 1, options: ['one', 'two'], correct: 'three' }],
        {},
      ),
    ).toMatchObject({ kind: 'invalid_key' });
  });

  it('scores an empty annotation answer incorrect against a valid key', () => {
    expect(
      scoreObjectiveAttempt('annotation', annotation, { '1': [] }),
    ).toMatchObject({
      kind: 'scored',
      score: { correctCount: 0, questions: { '1': 'incorrect' } },
    });
  });

  it('requires annotation phrases to occur once as whole words (#2410)', () => {
    // 'is' is a substring of 'issues' but a whole word only in 'There is'.
    const rows = [
      {
        questions_no: 1,
        text_for_annotation: 'There is a problem with the issues.',
        correct: ['is'],
      },
    ];
    expect(objectiveExerciseKeyError('annotation', rows)).toBeUndefined();
    expect(
      objectiveExerciseKeyError('annotation', [
        { ...rows[0], text_for_annotation: 'There is an is.' },
      ]),
    ).toMatch(/question 1: /);
  });

  it('treats a combining mark as part of the word (#2410)', () => {
    const rows = [
      {
        questions_no: 1,
        // NFD: "ca" is followed by a combining grave accent, so it is not a
        // whole word at that position.
        text_for_annotation: 'ca\u0300 phe',
        correct: ['ca'],
      },
      {
        questions_no: 2,
        text_for_annotation: 'the ca phe shop',
        correct: ['ca'],
      },
    ];
    expect(objectiveExerciseKeyError('annotation', rows)).toMatch(
      /question 1: /,
    );
    expect(objectiveExerciseKeyError('annotation', [rows[1]])).toBeUndefined();
  });
});

describe('objectiveExerciseKeyError', () => {
  it.each([
    ['multiple_choice_single', single],
    ['multiple_choice_multiple', multiple],
    ['choose_from_list', choose],
    ['gap_filling', gap],
    ['annotation', annotation],
    ['reorder', reorder],
  ] as const)('accepts a valid %s key', (type, exercise) => {
    expect(objectiveExerciseKeyError(type, exercise)).toBeUndefined();
  });

  it.each([
    [
      'multiple_choice_single',
      [{ questions_no: 1, options: { A: 'is' }, correct: 'B' }],
    ],
    [
      'multiple_choice_multiple',
      [{ questions_no: 1, options: { A: 'a' }, correct: ['A', 'B'] }],
    ],
    [
      'multiple_choice_multiple',
      [{ questions_no: 1, options: { A: 'a' }, correct: ['A', 'A'] }],
    ],
    [
      'choose_from_list',
      [{ questions_no: 1, options: ['one', 'two'], correct: 'three' }],
    ],
    ['gap_filling', [{ questions_no: 1, correct: 'increases' }]],
    [
      'annotation',
      [{ questions_no: 1, text_for_annotation: 'text', correct: 'phrase' }],
    ],
    ['reorder', [{ questions_no: 1, options: ['a', 'b'], correct: 'A-A' }]],
    ['reorder', [{ questions_no: 1, options: ['a', 'b'], correct: 'A-C' }]],
    ['gap_filling', [{ questions_no: 1 }, { questions_no: 1 }]],
    ['gap_filling', [{ questions_no: 1, correct: [] }]],
    [
      'annotation',
      [{ questions_no: 1, text_for_annotation: 'x', correct: [] }],
    ],
    [
      'annotation',
      [
        {
          questions_no: 1,
          text_for_annotation: 'one phrase',
          correct: ['missing'],
        },
      ],
    ],
    [
      'annotation',
      [
        {
          questions_no: 1,
          text_for_annotation: 'was rising, was rising',
          correct: ['was rising'],
        },
      ],
    ],
    [
      'annotation',
      [
        {
          questions_no: 1,
          text_for_annotation: 'some text',
          correct: [''],
        },
      ],
    ],
  ] as const)('rejects an invalid %s key', (type, exercise) => {
    expect(objectiveExerciseKeyError(type, [...exercise])).toEqual(
      expect.any(String),
    );
  });
});

describe('finiteChoiceAnswerKeyError', () => {
  it('accepts key values that name a returned option', () => {
    expect(
      finiteChoiceAnswerKeyError('multiple_choice_single', { A: 'is' }, 'A'),
    ).toBeUndefined();
    expect(
      finiteChoiceAnswerKeyError('multiple_choice_multiple', { A: 'a' }, ['A']),
    ).toBeUndefined();
    expect(
      finiteChoiceAnswerKeyError('choose_from_list', ['one', 'two'], 'two'),
    ).toBeUndefined();
  });

  it.each([
    ['multiple_choice_single', { A: 'is' }, 'E'],
    ['multiple_choice_single', { A: 'is' }, 'a'],
    ['multiple_choice_multiple', { A: 'a' }, ['A', 'E']],
    ['choose_from_list', ['one', 'two'], 'One'],
  ] as const)('rejects %s %j', (type, options, correct) => {
    expect(finiteChoiceAnswerKeyError(type, options, correct)).toEqual(
      expect.any(String),
    );
  });
});
