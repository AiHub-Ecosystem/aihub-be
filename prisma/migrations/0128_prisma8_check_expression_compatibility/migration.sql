-- Prisma 8 compares mapped CHECK bodies byte-for-byte while signing a
-- contract. Add equivalent canonical checks without scanning existing rows;
-- the historical checks remain active until the next migration.
ALTER TABLE idempotency_records
  ADD CONSTRAINT idempotency_records_idempotency_key_prisma8_contract_check
    CHECK (
      (length(idempotency_key) >= 1)
      AND (length(idempotency_key) <= 255)
      AND (octet_length(idempotency_key) <= 255)
    ) NOT VALID;

ALTER TABLE organization_identity_configs
  ADD CONSTRAINT organization_identity_configs_issuer_prisma8_contract_check
    CHECK (
      (length(issuer) >= 1)
      AND (length(issuer) <= 2048)
      AND (issuer = btrim(issuer))
    ) NOT VALID;
