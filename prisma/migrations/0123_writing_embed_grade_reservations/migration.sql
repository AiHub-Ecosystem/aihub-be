-- Durable per-question reservation ledger for Writing embed-session grades
-- (#2596, ADR-0283 decision 11). Enforces at most 5 provider grades per
-- question per exercise in any rolling 24-hour window across all sessions.
-- Uncommitted rows hold a short lease (`expires_at`) so a process crash never
-- blocks a learner for 24 hours; committed rows set `expires_at` to 24 hours
-- after `reserved_at`. Daily `idempotency-cleanup` removes expired rows, and
-- learner exercise deletion cascades.
CREATE TABLE writing_embed_grade_reservations (
  reservation_id TEXT PRIMARY KEY,
  exercise_id TEXT NOT NULL REFERENCES writing_practice_exercises (exercise_id) ON DELETE CASCADE, -- squawk-ignore adding-foreign-key-constraint -- new empty table cascades with retained exercise; approved: #2596
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  question_no INTEGER NOT NULL CHECK (question_no >= 1), -- squawk-ignore prefer-bigint-over-int -- a question position inside one retained exercise; approved: #2596
  state TEXT NOT NULL CHECK (state IN ('reserved', 'consumed')),
  reserved_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT writing_embed_grade_reservations_state_fields CHECK (
    expires_at > reserved_at
    AND (
      (state = 'reserved' AND consumed_at IS NULL)
      OR
      (state = 'consumed' AND consumed_at IS NOT NULL)
    )
  )
);

-- Serves both the rolling 24-hour per-question slot check and the
-- exercise_id foreign-key cascade check.
CREATE INDEX writing_embed_grade_reservations_window_idx
  ON writing_embed_grade_reservations (exercise_id, question_no, reserved_at DESC);

CREATE INDEX writing_embed_grade_reservations_expiry_idx
  ON writing_embed_grade_reservations (expires_at);
