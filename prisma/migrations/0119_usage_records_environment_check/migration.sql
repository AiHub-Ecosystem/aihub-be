-- #242: bind usage_records.environment to the four declared AIHUB request
-- environments. Added NOT VALID so existing rows are not scanned during deploy;
-- validated as a separate statement in 0120 so a failure names the offending
-- rows instead of aborting the deploy. All four values are written by the
-- previous application version, so a rolling deploy stays compatible.
ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_environment_check
  CHECK (environment IN ('development', 'staging', 'production', 'sandbox')) NOT VALID;
