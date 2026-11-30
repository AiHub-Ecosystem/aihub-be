-- Account closure (ADR-0209, ADR-0210): `closed` is a terminal Local Account
-- Status, and the closure act is a status audit event carrying why.
ALTER TABLE user_accounts
  DROP CONSTRAINT user_accounts_status_check; -- squawk-ignore ban-drop-constraint -- widened in the same transaction for #650

ALTER TABLE user_accounts
  ADD CONSTRAINT user_accounts_status_check
  CHECK (status IN ('pending_verification', 'active', 'disabled', 'closed')) NOT VALID;

ALTER TABLE user_account_status_audits
  ADD COLUMN reason text;

ALTER TABLE user_account_status_audits
  DROP CONSTRAINT user_account_status_audits_action_check; -- squawk-ignore ban-drop-constraint -- widened in the same transaction for #650

ALTER TABLE user_account_status_audits
  ADD CONSTRAINT user_account_status_audits_action_check
  CHECK (action IN (
    'user_account.disabled',
    'user_account.restored',
    'user_account.closed',
    'refresh_session.revoked_all'
  )) NOT VALID;

ALTER TABLE user_account_status_audits
  DROP CONSTRAINT user_account_status_audits_check; -- squawk-ignore ban-drop-constraint -- widened in the same transaction for #650

ALTER TABLE user_account_status_audits
  ADD CONSTRAINT user_account_status_audits_check CHECK (
    (action IN ('user_account.disabled', 'user_account.restored')
      AND user_account_id IS NOT NULL AND reason IS NULL)
    OR
    (action = 'user_account.closed'
      AND user_account_id IS NOT NULL
      AND reason IS NOT NULL
      AND reason IN ('subject_request', 'operator_decision'))
    OR
    (action = 'refresh_session.revoked_all'
      AND user_account_id IS NULL AND reason IS NULL)
  ) NOT VALID;
