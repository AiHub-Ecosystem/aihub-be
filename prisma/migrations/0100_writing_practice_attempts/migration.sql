-- Immutable Writing practice-session attempts (#2412, ADR-0254 decisions 11
-- to 13 and 18).
--
-- One row per submitted attempt, written in the same transaction as its
-- completed idempotency record. The foreign key cascades from the retained
-- exercise, so subject erasure removes attempts with their exercise.
-- Reported scores stay separate from the server-verified score.
--
-- Compatibility: this migration only adds a new table.

CREATE TABLE writing_practice_attempts (
  attempt_id TEXT PRIMARY KEY,
  exercise_id TEXT NOT NULL REFERENCES writing_practice_exercises (exercise_id) ON DELETE CASCADE, -- squawk-ignore adding-foreign-key-constraint -- new empty table inside the transactional migration runner; approved: #2412
  environment TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  answers_format TEXT NOT NULL CHECK (answers_format = 'by-question-number'),
  answers JSONB NOT NULL CHECK (jsonb_typeof(answers) = 'array'),
  reported_score JSONB CHECK (reported_score IS NULL OR jsonb_typeof(reported_score) = 'object'),
  verified_score JSONB NOT NULL CHECK (jsonb_typeof(verified_score) = 'object'),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0), -- squawk-ignore prefer-bigint-over-int -- a learner-reported duration in milliseconds, bounded by the 256 KiB request ceiling; approved: #2412
  completed_at TEXT,
  server_receipt_time TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status = 'verified')
);

CREATE INDEX writing_practice_attempts_subject_idx
  ON writing_practice_attempts (organization_id, end_user_id, exercise_id, server_receipt_time);

CREATE INDEX writing_practice_attempts_exercise_idx
  ON writing_practice_attempts (exercise_id, server_receipt_time);
