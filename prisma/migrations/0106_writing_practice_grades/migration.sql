-- Immutable Writing practice grades and their verification evidence
-- (#2414, ADR-0254 decisions 14 to 18).
--
-- A grade is written in the same transaction as its completed idempotency
-- record. Attempts retain the selected grade IDs and reasons in JSONB, plus
-- the aggregate in tenths so half-up rounding is integer arithmetic.
--
-- Compatibility: this migration adds a table and nullable columns. Previous
-- releases ignore them, and existing attempts keep their verified score.

CREATE TABLE writing_practice_grades (
  grade_id TEXT PRIMARY KEY,
  exercise_id TEXT NOT NULL REFERENCES writing_practice_exercises (exercise_id) ON DELETE CASCADE, -- squawk-ignore adding-foreign-key-constraint -- new empty table inside the transactional migration runner; approved: #2414
  environment TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  question_no INTEGER NOT NULL CHECK (question_no >= 1), -- squawk-ignore prefer-bigint-over-int -- a question position inside one retained exercise; approved: #2414
  answer_sha256 TEXT NOT NULL CHECK (answer_sha256 ~ '^[0-9a-f]{64}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  score INTEGER CHECK (score IS NULL OR score BETWEEN 1 AND 10), -- squawk-ignore prefer-bigint-over-int -- a fixed 1-10 practice score; approved: #2414
  feedback TEXT,
  error_code TEXT,
  error_retryable BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT writing_practice_grades_outcome_fields CHECK (
    (outcome = 'succeeded' AND score IS NOT NULL AND feedback IS NOT NULL
      AND error_code IS NULL AND error_retryable IS NULL)
    OR
    (outcome = 'failed' AND score IS NULL AND feedback IS NULL
      AND error_code IS NOT NULL AND error_retryable IS NOT NULL)
  )
);

CREATE INDEX writing_practice_grades_verification_idx
  ON writing_practice_grades (
    environment,
    organization_id,
    end_user_id,
    exercise_id,
    question_no,
    answer_sha256,
    created_at DESC,
    grade_id DESC
  );

CREATE INDEX writing_practice_grades_subject_idx
  ON writing_practice_grades (organization_id, end_user_id);

-- The exercise_id foreign key is checked on every exercise delete; this
-- index covers its referencing column.
CREATE INDEX writing_practice_grades_exercise_idx
  ON writing_practice_grades (exercise_id);

ALTER TABLE writing_practice_attempts
  ADD COLUMN aggregate_tenths INTEGER -- squawk-ignore prefer-bigint-over-int -- a mean of 1-10 scores in tenths, bounded 10-100; approved: #2414
    CHECK (aggregate_tenths IS NULL OR aggregate_tenths BETWEEN 10 AND 100),
  ADD COLUMN grade_verification JSONB
    CHECK (grade_verification IS NULL OR jsonb_typeof(grade_verification) = 'object');

-- A short-writing attempt with an unselected question is `unverified` with no
-- verified score (ADR-0254 decision 17). Only short_writing attempts can be
-- unverified, and 2.27.0 is the first release that accepts them. The previous
-- checks permit a strict subset of the widened values below, replaced in the
-- same transaction; new checks are NOT VALID so the table stays writable.
ALTER TABLE writing_practice_attempts
  ALTER COLUMN verified_score DROP NOT NULL; -- squawk-ignore ban-drop-not-null -- only an unverified short-writing attempt stores null; 2.27.0 is the first release that accepts one; approved: #2414

ALTER TABLE writing_practice_attempts
  DROP CONSTRAINT IF EXISTS writing_practice_attempts_verified_score_check; -- squawk-ignore ban-drop-constraint -- existing check is replaced in the same transaction; approved: #2414

ALTER TABLE writing_practice_attempts
  ADD CONSTRAINT writing_practice_attempts_verified_score_check
  CHECK (verified_score IS NULL OR jsonb_typeof(verified_score) = 'object') NOT VALID;

ALTER TABLE writing_practice_attempts
  DROP CONSTRAINT IF EXISTS writing_practice_attempts_status_check; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2414

ALTER TABLE writing_practice_attempts
  ADD CONSTRAINT writing_practice_attempts_status_check
  CHECK (status IN ('verified', 'unverified')) NOT VALID;
