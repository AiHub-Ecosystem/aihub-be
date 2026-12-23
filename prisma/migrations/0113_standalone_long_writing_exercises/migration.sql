-- Standalone Long Writing exercises have an opaque exercise id and no
-- practice-session identity. Existing session rows keep both values.

ALTER TABLE writing_practice_exercises
  ALTER COLUMN session_id DROP NOT NULL, -- squawk-ignore ban-drop-not-null -- additive storage for standalone exercises (#2503)
  ALTER COLUMN exercise_index DROP NOT NULL; -- squawk-ignore ban-drop-not-null -- additive storage for standalone exercises (#2503)

ALTER TABLE writing_practice_exercises
  ADD CONSTRAINT writing_practice_exercises_scope_shape_check
  CHECK ((session_id IS NULL) = (exercise_index IS NULL)) NOT VALID;
