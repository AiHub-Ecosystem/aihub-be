ALTER TABLE user_mfa_factors
  ADD COLUMN last_totp_step bigint,
  ADD COLUMN recovery_codes_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE email_delivery_requests
  DROP CONSTRAINT email_delivery_requests_kind_check; -- squawk-ignore ban-drop-constraint -- widened in the same transaction for #665

ALTER TABLE email_delivery_requests
  ADD CONSTRAINT email_delivery_requests_kind_check CHECK (kind IN (
    'verification_email',
    'password_reset_email',
    'organization_invite_email',
    'mfa_enabled_notification',
    'mfa_removed_notification',
    'api_key_near_expiry_notification',
    'password_changed_notification',
    'mfa_recovery_codes_regenerated_notification'
  )) NOT VALID;
