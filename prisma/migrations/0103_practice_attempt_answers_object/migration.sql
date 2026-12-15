-- Attempt answers align with the bundle and grading vectors (#2412
-- alignment): keyed by question number as an object, matching ADR-0254
-- decision 11. The array form shipped in 0100 was replaced before any
-- client integrated; no stored rows carry the old shape.

ALTER TABLE writing_practice_attempts
  DROP CONSTRAINT IF EXISTS writing_practice_attempts_answers_check; -- squawk-ignore ban-drop-constraint -- existing check permits only the replaced array shape; approved: #2412

ALTER TABLE writing_practice_attempts
  ADD CONSTRAINT writing_practice_attempts_answers_check CHECK (jsonb_typeof(answers) = 'object') NOT VALID;
