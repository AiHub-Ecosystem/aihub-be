export interface CandidateGrade {
  readonly gradeId: string;
  readonly questionNo: number;
  readonly answerSha256: string;
  readonly outcome: 'succeeded' | 'failed';
  readonly score: number | null;
  readonly createdAt: Date;
}

export type GradeVerificationReason = 'missing_grade' | 'grade_failed';

export interface GradeVerificationEvidence {
  readonly selectedGradeIds: Readonly<Record<string, string>>;
  readonly reasons: Readonly<Record<string, GradeVerificationReason>>;
}

export type AttemptVerification =
  | {
      readonly status: 'verified';
      readonly aggregateTenths: number;
      readonly gradeVerification: GradeVerificationEvidence;
    }
  | {
      readonly status: 'unverified';
      readonly aggregateTenths: null;
      readonly gradeVerification: GradeVerificationEvidence;
    };

function newest(left: CandidateGrade, right: CandidateGrade): CandidateGrade {
  const byTime = right.createdAt.getTime() - left.createdAt.getTime();
  if (byTime !== 0) return byTime > 0 ? right : left;
  return right.gradeId > left.gradeId ? right : left;
}

/**
 * Verifies a short-writing attempt from immutable grade rows. The caller
 * supplies only grades committed by the server-side attempt boundary.
 */
export function verifyShortWritingAttempt(
  questionNumbers: readonly number[],
  answerHashes: Readonly<Record<string, string>>,
  boundary: Date,
  grades: readonly CandidateGrade[],
): AttemptVerification {
  const selectedGradeIds: Record<string, string> = {};
  const reasons: Record<string, GradeVerificationReason> = {};
  const scores: number[] = [];

  for (const questionNo of questionNumbers) {
    const key = String(questionNo);
    const answerHash = answerHashes[key];
    let candidate: CandidateGrade | undefined;
    if (answerHash !== undefined) {
      for (const grade of grades) {
        if (
          grade.questionNo !== questionNo ||
          grade.answerSha256 !== answerHash ||
          grade.createdAt.getTime() > boundary.getTime()
        ) {
          continue;
        }
        candidate = candidate === undefined ? grade : newest(candidate, grade);
      }
    }
    if (candidate === undefined) {
      reasons[key] = 'missing_grade';
    } else if (candidate.outcome === 'failed' || candidate.score === null) {
      reasons[key] = 'grade_failed';
    } else {
      selectedGradeIds[key] = candidate.gradeId;
      scores.push(candidate.score);
    }
  }

  if (Object.keys(reasons).length > 0) {
    return {
      status: 'unverified',
      aggregateTenths: null,
      gradeVerification: { selectedGradeIds, reasons },
    };
  }
  const sum = scores.reduce((total, score) => total + score, 0);
  return {
    status: 'verified',
    aggregateTenths: Math.floor(
      (sum * 20 + scores.length) / (2 * scores.length),
    ),
    gradeVerification: { selectedGradeIds, reasons },
  };
}
