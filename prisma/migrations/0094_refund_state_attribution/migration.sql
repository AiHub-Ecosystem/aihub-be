ALTER TABLE "email_delivery_requests"
  ADD COLUMN "reservation_generation" integer NOT NULL DEFAULT 0, -- squawk-ignore prefer-bigint-over-int -- bounded by the three-attempt lifecycle; approved: #2353
  ADD COLUMN "refund_committed_at" timestamptz,
  ADD COLUMN "outcome_unknown_reason" text;

ALTER TABLE "email_delivery_requests"
  ADD CONSTRAINT "email_delivery_requests_outcome_unknown_reason_check"
  CHECK (outcome_unknown_reason IS NULL OR outcome_unknown_reason IN (
    'process_death_before_refund',
    'payload_changed_conflict',
    'lease_expired_exhausted',
    'unknown'
  )) NOT VALID;

CREATE INDEX IF NOT EXISTS "email_delivery_requests_refund_intent_idx" -- squawk-ignore require-concurrent-index-creation -- index added by the transactional migration runner; approved: #2353
  ON "email_delivery_requests" (kind, last_attempt_at)
  WHERE status = 'queued' AND refund_intent IS NOT NULL
    AND refund_committed_at IS NULL;
