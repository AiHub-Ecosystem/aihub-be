ALTER TABLE email_delivery_requests
  DROP CONSTRAINT email_delivery_requests_kind_check; -- squawk-ignore ban-drop-constraint -- widened in the same transaction for #654

ALTER TABLE email_delivery_requests
  ADD CONSTRAINT email_delivery_requests_kind_check CHECK (kind IN (
    'verification_email',
    'password_reset_email',
    'organization_invite_email',
    'mfa_enabled_notification',
    'mfa_removed_notification',
    'api_key_near_expiry_notification',
    'password_changed_notification',
    'mfa_recovery_codes_regenerated_notification',
    'account_closure_confirmation_email'
  )) NOT VALID;

COMMENT ON COLUMN email_delivery_requests.last_error_code IS
  'Bounded dispatch failure code: timeout, provider_rejected, provider_permanent_rejection, outcome_unknown, payload_unreadable, key_unavailable, delivery_window_expired. Never a cancel reason.';
