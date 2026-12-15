-- Immutable Writing practice-session exercise snapshots (#2411, ADR-0254
-- decisions 3, 7, 8 and 18).
--
-- One row per (Environment, Organization, End-User ID, caller session UUID,
-- exercise_index); the AIHUB `exercise_id` is derived deterministically from
-- that identity, so concurrent completions and reopening after the 24-hour
-- idempotency replay window converge on the same row. Rows are retained
-- until an authorized erasure request; nothing expires them by time.
--
-- Compatibility: this migration only adds a new table. The previous release
-- ignores it, and a rollback never strands written data because readers for
-- these rows ship before writers (#2411 readers-before-writers).

CREATE TABLE writing_practice_exercises (
  exercise_id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  exercise_index INTEGER NOT NULL CHECK (exercise_index >= 1), -- squawk-ignore prefer-bigint-over-int -- a position inside one session plan, bounded by the provider plan; approved: #2411
  meta JSONB NOT NULL CHECK (jsonb_typeof(meta) = 'object'),
  exercise JSONB NOT NULL CHECK (jsonb_typeof(exercise) = 'array'),
  planned_types JSONB NOT NULL CHECK (jsonb_typeof(planned_types) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT writing_practice_exercises_owner_session_idx
    UNIQUE (environment, organization_id, end_user_id, session_id, exercise_index)
);

CREATE INDEX writing_practice_exercises_subject_idx
  ON writing_practice_exercises (organization_id, end_user_id);
