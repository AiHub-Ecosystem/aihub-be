import { internalError } from '@/common/errors/app-error';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import { canonicalJson } from '@/common/serialization/canonical-json';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  StoredPracticeGrade,
  StoredPracticeGradeRow,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { CandidateGrade } from '@/modules/writing/grading/domain/writing-practice-verification';

const GRADE_COLUMNS = `
  grade_id, exercise_id, environment, organization_id, end_user_id,
  question_no, answer_sha256, outcome, score, feedback, error_code,
  error_retryable, created_at
`;

const INSERT_GRADE_SQL = `
  INSERT INTO writing_practice_grades (
    grade_id,
    exercise_id,
    environment,
    organization_id,
    end_user_id,
    question_no,
    answer_sha256,
    outcome,
    score,
    feedback,
    error_code,
    error_retryable,
    created_at
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())
  ON CONFLICT (grade_id) DO NOTHING
  RETURNING ${GRADE_COLUMNS}
`;

const SELECT_GRADE_SQL = `
  SELECT ${GRADE_COLUMNS}
  FROM writing_practice_grades
  WHERE grade_id = $1
`;

interface GradeRow {
  readonly grade_id: string;
  readonly exercise_id: string;
  readonly environment: AihubEnvironment;
  readonly organization_id: string;
  readonly end_user_id: string;
  readonly question_no: number;
  readonly answer_sha256: string;
  readonly outcome: string;
  readonly score: number | null;
  readonly feedback: string | null;
  readonly error_code: string | null;
  readonly error_retryable: boolean | null;
  readonly created_at: Date;
}

const GRADE_ROW_CODECS = {
  grade_id: 'pg/text@1',
  exercise_id: 'pg/text@1',
  environment: 'pg/text@1',
  organization_id: 'pg/text@1',
  end_user_id: 'pg/text@1',
  question_no: 'pg/int4@1',
  answer_sha256: 'pg/text@1',
  outcome: 'pg/text@1',
  score: { codecId: 'pg/int4@1', nullable: true },
  feedback: { codecId: 'pg/text@1', nullable: true },
  error_code: { codecId: 'pg/text@1', nullable: true },
  error_retryable: { codecId: 'pg/bool@1', nullable: true },
  created_at: 'pg/timestamptz-date@1',
} as const;

function parseOutcome(outcome: string): StoredPracticeGrade['outcome'] {
  if (outcome === 'succeeded' || outcome === 'failed') return outcome;
  throw internalError('stored practice grade outcome is invalid');
}

/** The one mapper from a stored grade row; `outcome` is parsed, never guessed. */
function storedGrade(row: GradeRow): StoredPracticeGradeRow {
  return {
    gradeId: row.grade_id,
    exerciseId: row.exercise_id,
    environment: row.environment,
    organizationId: row.organization_id,
    endUserId: row.end_user_id,
    questionNo: row.question_no,
    answerSha256: row.answer_sha256,
    outcome: parseOutcome(row.outcome),
    score: row.score,
    feedback: row.feedback,
    errorCode: row.error_code,
    errorRetryable: row.error_retryable,
    createdAt: row.created_at.toISOString(),
  };
}

/** Same conflict rule as the insert: every stored field but the commit time. */
function matches(
  existing: StoredPracticeGradeRow,
  grade: StoredPracticeGrade,
): boolean {
  const {
    gradeId: _existingId,
    createdAt: _createdAt,
    ...existingContent
  } = existing;
  const { gradeId: _gradeId, ...gradeContent } = grade;
  return canonicalJson(existingContent) === canonicalJson(gradeContent);
}

export class PostgresWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insertGrade(
    transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<StoredPracticeGradeRow> {
    const client = transaction as PrismaTransactionClient;
    const inserted = await queryRawRows<GradeRow>(
      client,
      INSERT_GRADE_SQL,
      [
        grade.gradeId,
        grade.exerciseId,
        grade.environment,
        grade.organizationId,
        grade.endUserId,
        grade.questionNo,
        grade.answerSha256,
        grade.outcome,
        grade.score,
        grade.feedback,
        grade.errorCode,
        grade.errorRetryable,
      ],
      GRADE_ROW_CODECS,
    );
    const row = inserted[0];
    if (row !== undefined) return storedGrade(row);
    const existingRows = await queryRawRows<GradeRow>(
      client,
      SELECT_GRADE_SQL,
      [grade.gradeId],
      GRADE_ROW_CODECS,
    );
    const existing = existingRows[0];
    if (existing === undefined) {
      throw internalError('stored practice grade is missing');
    }
    const stored = storedGrade(existing);
    if (!matches(stored, grade)) {
      throw internalError('stored practice grade differs from the result');
    }
    return stored;
  }

  async findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction: unknown,
  ): Promise<readonly CandidateGrade[]> {
    const client = transaction as PrismaTransactionClient;
    // Only rows visible to this transaction are committed, and the attempt
    // reads its submission boundary after this select, so a grade that
    // commits later is never selected (ADR-0254 decision 16).
    // Known limit: created_at is the INSERT time (clock_timestamp()), not the
    // commit time, so two racing successes can order differently from their
    // commits. The boundary check above still excludes the later commit.
    // No ORDER BY on purpose: the domain owns which grade wins
    // (selectNewestGrade), so the store returns candidates in any order.
    const rows = await client.orm.public.WritingPracticeGrade.where({
      environment: owner.environment,
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      exerciseId,
    })
      .select(
        'gradeId',
        'questionNo',
        'answerSha256',
        'outcome',
        'score',
        'createdAt',
      )
      .all();
    return rows.map((row) => ({
      gradeId: row.gradeId,
      questionNo: row.questionNo,
      answerSha256: row.answerSha256,
      outcome: parseOutcome(row.outcome),
      score: row.score,
      createdAt: row.createdAt,
    }));
  }

  async recordFailedGrade(grade: StoredPracticeGrade): Promise<void> {
    await this.insertGrade(this.client, grade);
  }

  async eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    const rows = await this.client.orm.public.WritingPracticeGrade.where(
      (f, { fns }) =>
        fns.and(
          f.organizationId.eq(subject.organizationId),
          f.endUserId.eq(subject.endUserId),
        ),
    )
      .select('gradeId')
      .limit(limit)
      .all();
    if (rows.length === 0) return 0;
    return this.client.orm.public.WritingPracticeGrade.where((f) =>
      f.gradeId.in(rows.map((row) => row.gradeId)),
    ).deleteAndCount();
  }

  async countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.client.orm.public.WritingPracticeGrade.where({
      organizationId: subject.organizationId,
      endUserId: subject.endUserId,
    })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count);
  }
}
