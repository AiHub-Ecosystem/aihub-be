-- The post-restore blanket invalidation of outstanding one-time tokens
-- (ADR-0263 decision 5, #2437) is recorded as a global status audit act.
-- The previous checks permit a strict subset of the widened values below,
-- replaced in the same transaction.

ALTER TABLE user_account_status_audits
  DROP CONSTRAINT IF EXISTS user_account_status_audits_action_check; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2437

ALTER TABLE user_account_status_audits
  ADD CONSTRAINT user_account_status_audits_action_check
  CHECK (action IN (
    'user_account.disabled',
    'user_account.restored',
    'user_account.closed',
    'refresh_session.revoked_all',
    'one_time_token.invalidated_all'
  )) NOT VALID;

ALTER TABLE user_account_status_audits
  DROP CONSTRAINT IF EXISTS user_account_status_audits_check; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2437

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
    OR
    (action = 'one_time_token.invalidated_all'
      AND user_account_id IS NULL AND reason IS NULL)
  ) NOT VALID;
