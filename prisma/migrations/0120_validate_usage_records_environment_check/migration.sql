-- Validate the row-shape check after it was added without a table scan in 0119.
ALTER TABLE usage_records
  VALIDATE CONSTRAINT usage_records_environment_check;
