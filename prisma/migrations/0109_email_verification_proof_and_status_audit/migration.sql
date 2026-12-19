-- Email Verification Proof survives operator status changes, and the status
-- audit records the transition it saw (ADR-0272, #2216).
--
-- `email_verified_at` is the durable proof that an account accepted a token
-- for its email. Status is not proof: a disable collapses `pending_verification`
-- and `active` alike, so restore reads this column instead of the status.

ALTER TABLE "user_accounts" ADD COLUMN "email_verified_at" TIMESTAMPTZ(6);

-- The only durable evidence already stored is the token that activated the
-- account. Migration 0018 gave every consumed token its reason, so a verified
-- token is exactly `consumed_reason = 'verified'`; an account without one stays
-- NULL and is treated as unproven until a supported recovery resolves it.
UPDATE "user_accounts" account
SET "email_verified_at" = proof."verified_at"
FROM (
  SELECT user_account_id, MIN(consumed_at) AS verified_at
  FROM email_verification_tokens
  WHERE consumed_reason = 'verified'
  GROUP BY user_account_id
) proof
WHERE account.id = proof.user_account_id;

-- A proven account is never back in pending verification: proof is written
-- when verification activates it, and nothing clears it. Left NOT VALID on
-- purpose: it applies to every new row, while a legacy row that would violate
-- it stays readable instead of failing this release (a later migration may
-- validate it once the report shows none remain).
ALTER TABLE "user_accounts"
  ADD CONSTRAINT "user_accounts_email_verified_not_pending_check"
  CHECK ("email_verified_at" IS NULL OR "status" <> 'pending_verification') NOT VALID;

ALTER TABLE "user_account_status_audits"
  ADD COLUMN "from_status" TEXT,
  ADD COLUMN "to_status" TEXT;

-- The recovery act reopens a disabled account for verification (ADR-0272).
-- Both old checks are replaced below by a strict superset of their values.
ALTER TABLE "user_account_status_audits"
  DROP CONSTRAINT IF EXISTS "user_account_status_audits_action_check"; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2216

ALTER TABLE "user_account_status_audits"
  ADD CONSTRAINT "user_account_status_audits_action_check"
  CHECK (action IN (
    'user_account.disabled',
    'user_account.restored',
    'user_account.closed',
    'user_account.verification_reopened',
    'refresh_session.revoked_all',
    'one_time_token.invalidated_all'
  )) NOT VALID;

-- The per-action shape check from 0104 gains the recovery act; every other
-- branch is unchanged.
ALTER TABLE "user_account_status_audits"
  DROP CONSTRAINT IF EXISTS "user_account_status_audits_check"; -- squawk-ignore ban-drop-constraint -- existing check permits a strict subset of the widened values below, replaced in the same transaction; approved: #2216

ALTER TABLE "user_account_status_audits"
  ADD CONSTRAINT "user_account_status_audits_check" CHECK (
    (action IN ('user_account.disabled', 'user_account.restored', 'user_account.verification_reopened')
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

-- Rows written before this migration carry no transition and stay NULL.
ALTER TABLE "user_account_status_audits"
  ADD CONSTRAINT "user_account_status_audits_transition_check" CHECK (
    (
      action IN (
        'user_account.disabled',
        'user_account.restored',
        'user_account.closed',
        'user_account.verification_reopened'
      )
      AND from_status IS NOT NULL
      AND to_status IS NOT NULL
      AND from_status IN ('pending_verification', 'active', 'disabled', 'closed')
      AND to_status IN ('pending_verification', 'active', 'disabled', 'closed')
    )
    OR
    (
      action IN ('refresh_session.revoked_all', 'one_time_token.invalidated_all')
      AND from_status IS NULL
      AND to_status IS NULL
    )
  ) NOT VALID;
