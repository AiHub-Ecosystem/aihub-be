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

function succeeded(grade: CandidateGrade): boolean {
  return grade.outcome === 'succeeded' && grade.score !== null;
}

/**
 * Verifies a short-writing attempt from immutable grade rows. The caller
 * supplies only grades committed by the server-side attempt boundary.
 * The newest successful grade is selected (ADR-0254 decision 16), so a
 * later failed regrade cannot hide an earlier success.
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
    let newestMatch: CandidateGrade | undefined;
    let newestSuccess: CandidateGrade | undefined;
    if (answerHash !== undefined) {
      for (const grade of grades) {
        if (
          grade.questionNo !== questionNo ||
          grade.answerSha256 !== answerHash ||
          grade.createdAt.getTime() > boundary.getTime()
        ) {
          continue;
        }
        newestMatch =
          newestMatch === undefined ? grade : newest(newestMatch, grade);
        if (succeeded(grade)) {
          newestSuccess =
            newestSuccess === undefined ? grade : newest(newestSuccess, grade);
        }
      }
    }
    if (newestSuccess !== undefined && newestSuccess.score !== null) {
      selectedGradeIds[key] = newestSuccess.gradeId;
      scores.push(newestSuccess.score);
    } else if (newestMatch === undefined) {
      reasons[key] = 'missing_grade';
    } else {
      reasons[key] = 'grade_failed';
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
