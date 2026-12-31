-- Validate the equivalent checks separately so each scan permits concurrent
-- writes. Then swap to the existing physical names in this migration
-- transaction, leaving the exact predicates required by the Prisma contract.
ALTER TABLE idempotency_records
  VALIDATE CONSTRAINT idempotency_records_idempotency_key_prisma8_contract_check;

ALTER TABLE organization_identity_configs
  VALIDATE CONSTRAINT organization_identity_configs_issuer_prisma8_contract_check;

ALTER TABLE idempotency_records
  DROP CONSTRAINT idempotency_records_idempotency_key_check; -- squawk-ignore ban-drop-constraint -- the validated equivalent is renamed below in this same transaction; approved: #2705

ALTER TABLE idempotency_records
  RENAME CONSTRAINT idempotency_records_idempotency_key_prisma8_contract_check -- squawk-ignore renaming-object -- restores the existing physical constraint name after validation; approved: #2705
  TO idempotency_records_idempotency_key_check;

ALTER TABLE organization_identity_configs
  DROP CONSTRAINT organization_identity_configs_issuer_check; -- squawk-ignore ban-drop-constraint -- the validated equivalent is renamed below in this same transaction; approved: #2705

ALTER TABLE organization_identity_configs
  RENAME CONSTRAINT organization_identity_configs_issuer_prisma8_contract_check -- squawk-ignore renaming-object -- restores the existing physical constraint name after validation; approved: #2705
  TO organization_identity_configs_issuer_check;
