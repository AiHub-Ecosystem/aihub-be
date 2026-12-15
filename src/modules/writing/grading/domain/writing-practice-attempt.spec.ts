import {
  gapFillingAnswerError,
  normalizeGapFillingAnswer,
  scoreGapFillingAttempt,
} from './writing-practice-attempt';

const questions = [
  { questions_no: 1, correct: ['increases'] },
  { questions_no: 2, correct: ['organise', 'organize'] },
  { questions_no: 3, correct: ['New York'] },
  { questions_no: 4, correct: ['café'] },
];

describe('normalizeGapFillingAnswer', () => {
  it.each([
    ['  Increases  ', 'increases'],
    ['new    york', 'new york'],
    ['café', 'café'],
    ['\tNew York\n', 'new york'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeGapFillingAnswer(input)).toBe(expected);
  });
});

describe('scoreGapFillingAttempt', () => {
  it('scores matching alternatives and keeps unanswered questions in the denominator', () => {
    expect(
      scoreGapFillingAttempt(questions, {
        '1': ' INCREASES ',
        '2': 'organize',
        '3': 'new   york',
      }),
    ).toEqual({ correctCount: 3, total: 4 });
  });

  it('counts wrong and missing answers as incorrect', () => {
    expect(
      scoreGapFillingAttempt(questions, {
        '1': 'decrease',
        '4': 'café',
      }),
    ).toEqual({ correctCount: 1, total: 4 });
  });

  it('scores an empty submission zero of the full denominator', () => {
    expect(scoreGapFillingAttempt(questions, {})).toEqual({
      correctCount: 0,
      total: 4,
    });
  });
});

describe('gapFillingAnswerError', () => {
  it('accepts a well-formed submission', () => {
    expect(
      gapFillingAnswerError(questions, { '1': 'increases', '4': '' }),
    ).toBeUndefined();
  });

  it('names the path of an unknown question number', () => {
    expect(gapFillingAnswerError(questions, { '9': 'x' })).toBe('answers.9');
  });

  it('names the path of a non-canonical question key', () => {
    expect(gapFillingAnswerError(questions, { '01': 'x' })).toBe('answers.01');
    expect(gapFillingAnswerError(questions, { x: 'y' })).toBe('answers.x');
  });
});
