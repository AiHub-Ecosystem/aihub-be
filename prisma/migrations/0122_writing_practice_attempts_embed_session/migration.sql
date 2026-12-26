-- Mark attempts submitted through a Writing embed session (#2594, ADR-0283).
-- A constant non-null default is metadata-only on PostgreSQL 11+, so this
-- does not rewrite the table and stays safe while the previous release
-- inserts rows without the column. The existing
-- writing_practice_attempts_exercise_idx (exercise_id, server_receipt_time)
-- index already supports the bounded 24-hour session-attempt count.
ALTER TABLE writing_practice_attempts
  ADD COLUMN from_embed_session BOOLEAN NOT NULL DEFAULT false;
