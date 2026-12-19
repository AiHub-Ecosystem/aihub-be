import {
  type CandidateGrade,
  selectNewestGrade,
  verifyShortWritingAttempt,
} from './writing-practice-verification';

const BOUNDARY = new Date('2026-12-16T00:00:00.000Z');

function grade(
  overrides: Partial<CandidateGrade> & Pick<CandidateGrade, 'gradeId'>,
): CandidateGrade {
  return {
    questionNo: 1,
    answerSha256: 'answer-1',
    outcome: 'succeeded',
    score: 7,
    createdAt: BOUNDARY,
    ...overrides,
  };
}

describe('verifyShortWritingAttempt', () => {
  it('selects the newest matching grade and retains its ID', () => {
    const result = verifyShortWritingAttempt(
      [1],
      {
        '1': 'answer-1',
      },
      [
        grade({ gradeId: 'b', createdAt: new Date(BOUNDARY.getTime() - 2) }),
        grade({
          gradeId: 'c',
          score: 9,
          createdAt: new Date(BOUNDARY.getTime() - 1),
        }),
        grade({ gradeId: 'a', createdAt: new Date(BOUNDARY.getTime() - 1) }),
      ],
    );

    expect(result).toEqual({
      status: 'verified',
      aggregateTenths: 90,
      gradeVerification: {
        selectedGradeIds: { '1': 'c' },
        reasons: {},
      },
    });
  });

  it('excludes a grade with another answer hash', () => {
    const result = verifyShortWritingAttempt([1], { '1': 'answer-1' }, [
      grade({ gradeId: 'selected' }),
      grade({ gradeId: 'other-answer', answerSha256: 'answer-2' }),
    ]);

    expect(result).toMatchObject({
      status: 'verified',
      aggregateTenths: 70,
      gradeVerification: {
        selectedGradeIds: { '1': 'selected' },
        reasons: {},
      },
    });
  });

  it.each([
    [[6, 7], 65],
    [[6, 6, 7], 63],
    [[7, 8], 75],
    [[9, 10], 95],
    [[5, 6], 55],
    [[8, 9, 9], 87],
  ])('rounds the mean %j half-up to %i tenths', (scores, tenths) => {
    const result = verifyShortWritingAttempt(
      scores.map((_, index) => index + 1),
      Object.fromEntries(
        scores.map((_, index) => [String(index + 1), `answer-${index + 1}`]),
      ),
      scores.map((score, index) =>
        grade({
          gradeId: `grade-${index + 1}`,
          questionNo: index + 1,
          answerSha256: `answer-${index + 1}`,
          score,
        }),
      ),
    );

    expect(result.status).toBe('verified');
    expect(result.aggregateTenths).toBe(tenths);
  });

  it('breaks a timestamp tie by the greatest grade ID', () => {
    const result = verifyShortWritingAttempt([1], { '1': 'answer-1' }, [
      grade({ gradeId: 'grade-a', score: 8 }),
      grade({ gradeId: 'grade-b', score: 9 }),
    ]);

    expect(result.gradeVerification.selectedGradeIds).toEqual({
      '1': 'grade-b',
    });
  });

  it('leaves no aggregate when any question is unanswered', () => {
    const result = verifyShortWritingAttempt([1, 2], { '1': 'answer-1' }, [
      grade({ gradeId: 'a' }),
    ]);

    expect(result).toEqual({
      status: 'unverified',
      aggregateTenths: null,
      gradeVerification: {
        selectedGradeIds: { '1': 'a' },
        reasons: { '2': 'missing_grade' },
      },
    });
  });

  it('selects an older success over a newer failure', () => {
    const result = verifyShortWritingAttempt([1], { '1': 'answer-1' }, [
      grade({ gradeId: 'older-success', score: 8 }),
      grade({
        gradeId: 'newer-failure',
        outcome: 'failed',
        score: null,
        createdAt: new Date(BOUNDARY.getTime() + 1),
      }),
    ]);

    expect(result).toEqual({
      status: 'verified',
      aggregateTenths: 80,
      gradeVerification: {
        selectedGradeIds: { '1': 'older-success' },
        reasons: {},
      },
    });
  });

  it('reports a failed newest matching grade and keeps no aggregate', () => {
    const result = verifyShortWritingAttempt(
      [1, 2],
      { '1': 'answer-1', '2': 'answer-2' },
      [
        grade({
          gradeId: 'ok',
          questionNo: 2,
          answerSha256: 'answer-2',
          score: 9,
        }),
        grade({
          gradeId: 'failed',
          outcome: 'failed',
          score: null,
          createdAt: BOUNDARY,
        }),
      ],
    );

    expect(result).toEqual({
      status: 'unverified',
      aggregateTenths: null,
      gradeVerification: {
        selectedGradeIds: { '2': 'ok' },
        reasons: { '1': 'grade_failed' },
      },
    });
  });

  it.each([
    [[7, 8, 8], 77],
    [[8, 8, 8, 9], 83],
    [[6, 7, 7, 7], 68],
    [[10], 100],
  ])('rounds the mean of %j half-up to one decimal', (scores, tenths) => {
    const result = verifyShortWritingAttempt(
      scores.map((_, index) => index + 1),
      Object.fromEntries(
        scores.map((_, index) => [String(index + 1), 'answer-1']),
      ),
      scores.map((score, index) =>
        grade({
          gradeId: String(index),
          questionNo: index + 1,
          answerSha256: 'answer-1',
          score,
        }),
      ),
    );

    expect(result.aggregateTenths).toBe(tenths);
  });
});

describe('selectNewestGrade', () => {
  it('returns undefined for no candidates', () => {
    expect(selectNewestGrade([])).toBeUndefined();
  });

  it('picks the latest commit time regardless of input order', () => {
    const older = grade({ gradeId: 'older', createdAt: new Date(0) });
    const newer = grade({ gradeId: 'newer', createdAt: new Date(2) });
    expect(selectNewestGrade([older, newer])).toBe(newer);
    expect(selectNewestGrade([newer, older])).toBe(newer);
  });

  it('breaks a timestamp tie by the greatest grade ID', () => {
    const a = grade({ gradeId: 'grade-a' });
    const b = grade({ gradeId: 'grade-b' });
    expect(selectNewestGrade([a, b])).toBe(b);
    expect(selectNewestGrade([b, a])).toBe(b);
  });
});
