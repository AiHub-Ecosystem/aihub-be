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
      scoreGapFillingAttempt(questions, [
        { question_no: 1, answer: ' INCREASES ' },
        { question_no: 2, answer: 'organize' },
        { question_no: 3, answer: 'new   york' },
      ]),
    ).toEqual({ correctCount: 3, total: 4 });
  });

  it('counts wrong and missing answers as incorrect', () => {
    expect(
      scoreGapFillingAttempt(questions, [
        { question_no: 1, answer: 'decrease' },
        { question_no: 4, answer: 'café' },
      ]),
    ).toEqual({ correctCount: 1, total: 4 });
  });

  it('scores an empty submission zero of the full denominator', () => {
    expect(scoreGapFillingAttempt(questions, [])).toEqual({
      correctCount: 0,
      total: 4,
    });
  });
});

describe('gapFillingAnswerError', () => {
  it('accepts a well-formed submission', () => {
    expect(
      gapFillingAnswerError(questions, [
        { question_no: 1, answer: 'increases' },
        { question_no: 4, answer: '' },
      ]),
    ).toBeUndefined();
  });

  it('names the path of a duplicate question_no', () => {
    expect(
      gapFillingAnswerError(questions, [
        { question_no: 1, answer: 'increases' },
        { question_no: 1, answer: 'increases' },
      ]),
    ).toBe('answers[1].question_no');
  });

  it('names the path of an unknown question_no', () => {
    expect(
      gapFillingAnswerError(questions, [{ question_no: 9, answer: 'x' }]),
    ).toBe('answers[0].question_no');
  });
});
