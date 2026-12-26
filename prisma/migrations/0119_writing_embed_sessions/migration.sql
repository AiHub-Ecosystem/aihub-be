-- Short-lived bearer credentials for one retained Writing exercise (#2594).
-- Only a SHA-256 token digest is persisted. Rows expire after four hours and
-- cascade with exercise deletion; learner erasure also deletes them explicitly.
CREATE TABLE writing_embed_sessions (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  api_key_hash TEXT NOT NULL CHECK (api_key_hash ~ '^[0-9a-f]{64}$'),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  exercise_id TEXT NOT NULL REFERENCES writing_practice_exercises (exercise_id) ON DELETE CASCADE, -- squawk-ignore adding-foreign-key-constraint -- new table cascades with retained exercise; approved: #2594
  embed_id TEXT NOT NULL,
  parent_origin TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (expires_at > created_at)
);

CREATE INDEX writing_embed_sessions_expiry_idx ON writing_embed_sessions (expires_at);
CREATE INDEX writing_embed_sessions_subject_idx ON writing_embed_sessions (organization_id, end_user_id);
