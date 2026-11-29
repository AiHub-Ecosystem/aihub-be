-- Additive, nullable and metadata-only. Existing/N-1 rows remain readable.
-- Rollback uses the previous application image; keep this column installed.
ALTER TABLE email_delivery_requests
  ADD COLUMN first_provider_handoff_at timestamptz(6);
