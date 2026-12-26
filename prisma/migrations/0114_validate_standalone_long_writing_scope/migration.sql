-- Validate the row-shape check after it was added without a table scan in 0113.
ALTER TABLE writing_practice_exercises
  VALIDATE CONSTRAINT writing_practice_exercises_scope_shape_check;
