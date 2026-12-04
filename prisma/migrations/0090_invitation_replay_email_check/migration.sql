-- #2217: an Organization invitation's idempotency replay snapshot keeps no
-- recipient email. The release before this one stopped writing it (#2269), so
-- this strips the snapshots written earlier and refuses the field from now on.
-- Rollback runs that release, which writes no email, so the check accepts its
-- writes. Added NOT VALID so the brief table lock ends with this migration;
-- 0091 validates every row, proving the strip left none behind.

UPDATE idempotency_records
SET response_body = response_body - 'email'
WHERE operation = 'organizations.invitations.create'
  AND response_body ? 'email';

ALTER TABLE idempotency_records
  ADD CONSTRAINT idempotency_records_invitation_replay_email_check
  CHECK (
    operation <> 'organizations.invitations.create'
    OR response_body IS NULL
    OR NOT (response_body ? 'email')
  ) NOT VALID;
