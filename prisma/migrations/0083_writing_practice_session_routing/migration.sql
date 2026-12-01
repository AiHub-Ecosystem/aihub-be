-- ADR-0109: defer RLS until #298 supplies a least-privilege runtime role.
CREATE TABLE writing_practice_session_assignments (
  session_key TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  end_user_id TEXT NOT NULL,
  use_dev BOOLEAN NOT NULL
);

CREATE INDEX writing_practice_assignment_subject_idx
  ON writing_practice_session_assignments (organization_id, end_user_id);

CREATE TABLE writing_practice_dev_control (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  paused BOOLEAN NOT NULL
);

INSERT INTO writing_practice_dev_control (id, paused) VALUES (1, FALSE);

CREATE TABLE writing_practice_dev_attempts (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
