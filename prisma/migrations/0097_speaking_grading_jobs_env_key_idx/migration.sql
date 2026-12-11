-- Scope the Speaking grading-job idempotency key constraint by environment so
-- one end user can hold independent jobs in Sandbox and Production (#2402).
-- squawk-ignore require-concurrent-index-deletion -- in-transaction cutover; approved: #2402
DROP INDEX IF EXISTS speaking_grading_jobs_org_user_key_idx;
-- squawk-ignore require-concurrent-index-creation -- transactional migration runner; approved: #2402
CREATE UNIQUE INDEX speaking_grading_jobs_org_env_user_key_idx
  ON speaking_grading_jobs (organization_id, environment, end_user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
