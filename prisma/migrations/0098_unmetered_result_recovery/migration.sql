-- Metering evidence stored with a result, and the recovered-row stamp (#510,
-- ADR-0257 amending ADR-0061).
--
-- The write that commits a result (idempotency `complete`, Speaking job
-- `succeed`) also stores that request's Metering evidence in the same
-- statement, so a result AIHUB can serve never lacks the evidence to rebuild
-- a lost `usage_records` row. `usage_records.recovered_at` marks rows the
-- recovery sweep wrote; `billing_basis` keeps its meaning.
--
-- Compatibility: every column is additive and nullable. The previous release
-- ignores them, and rows written before this migration keep NULL evidence, so
-- the sweep recovers only results committed after this migration ships (no
-- backfill). Apply this migration before the release that writes evidence.

ALTER TABLE idempotency_records
  ADD COLUMN metering_evidence jsonb;

ALTER TABLE speaking_grading_jobs
  ADD COLUMN metering_evidence jsonb;

ALTER TABLE usage_records
  ADD COLUMN recovered_at timestamptz;
