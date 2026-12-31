-- #2705: normalize legacy Production checks to the Prisma 8 contract.
-- Validation runs in the next migration so this transaction does not scan rows.

ALTER TABLE idempotency_records
  DROP CONSTRAINT IF EXISTS idempotency_records_idempotency_key_check; -- squawk-ignore ban-drop-constraint -- replace the existing check with its Prisma 8 contract form; approved: #2705

ALTER TABLE idempotency_records
  ADD CONSTRAINT idempotency_records_idempotency_key_check CHECK (
    ((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 255))
    AND (octet_length(idempotency_key) <= 255)
  ) NOT VALID;

ALTER TABLE organization_identity_configs
  DROP CONSTRAINT IF EXISTS organization_identity_configs_issuer_check; -- squawk-ignore ban-drop-constraint -- replace the existing check with its Prisma 8 contract form; approved: #2705

ALTER TABLE organization_identity_configs
  ADD CONSTRAINT organization_identity_configs_issuer_check CHECK (
    ((length(issuer) >= 1) AND (length(issuer) <= 2048))
    AND (issuer = btrim(issuer))
  ) NOT VALID;
