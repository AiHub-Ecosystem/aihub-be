ALTER TABLE user_accounts
  VALIDATE CONSTRAINT user_accounts_status_check;

ALTER TABLE user_account_status_audits
  VALIDATE CONSTRAINT user_account_status_audits_action_check;

ALTER TABLE user_account_status_audits
  VALIDATE CONSTRAINT user_account_status_audits_check;
