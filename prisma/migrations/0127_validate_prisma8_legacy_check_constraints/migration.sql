-- #2705: validate in a separate transaction to avoid read-blocking.

ALTER TABLE idempotency_records
  VALIDATE CONSTRAINT idempotency_records_idempotency_key_check;

ALTER TABLE organization_identity_configs
  VALIDATE CONSTRAINT organization_identity_configs_issuer_check;
