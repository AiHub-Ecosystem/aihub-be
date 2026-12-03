-- The Undeliverable Recipient List (#384, #2237): addresses the email provider
-- reported as a permanent bounce or a spam complaint. The dispatcher refuses a
-- listed recipient in the statement that spends a dispatch attempt.
--
-- The address is kept twice: as a keyed fingerprint under one Email Outbox key
-- version, for the dispatch lookup, and sealed, so an operator can list it and
-- the writer can re-fingerprint it before that key version is retired.
-- Removal closes the row instead of deleting it; the closed row is the audit
-- record of who removed the address and why.
CREATE TABLE undeliverable_recipients (
  id                   text        PRIMARY KEY
                                   CHECK (id ~ '^urc_[0-9A-HJKMNP-TV-Z]{26}$'),
  key_version          text        NOT NULL
                                   CHECK (char_length(key_version) BETWEEN 1 AND 128),
  address_hmac         text        NOT NULL CHECK (address_hmac ~ '^[0-9a-f]{64}$'),
  address_ciphertext   text        NOT NULL CHECK (char_length(address_ciphertext) > 0),
  reason               text        NOT NULL CHECK (reason IN ('hard_bounce', 'complaint')),
  first_event_at       timestamptz NOT NULL,
  last_event_at        timestamptz NOT NULL,
  event_count          bigint      NOT NULL DEFAULT 1 CHECK (event_count >= 1),
  created_at           timestamptz NOT NULL,
  removed_at           timestamptz,
  removed_reason       text        CHECK (char_length(removed_reason) BETWEEN 1 AND 500),
  removed_request_id   text        CHECK (char_length(removed_request_id) BETWEEN 1 AND 128),
  removed_actor_source text        CHECK (removed_actor_source IN
                                     ('authenticated_user', 'self_declared_operator', 'legacy_unknown')),
  CHECK (last_event_at >= first_event_at),
  CHECK (
    (removed_at IS NULL) = (removed_reason IS NULL)
    AND (removed_at IS NULL) = (removed_request_id IS NULL)
    AND (removed_at IS NULL) = (removed_actor_source IS NULL)
  )
);

-- One open listing per fingerprint; closed rows stay for their retention.
CREATE UNIQUE INDEX undeliverable_recipients_active_key
  ON undeliverable_recipients (key_version, address_hmac)
  WHERE removed_at IS NULL;

COMMENT ON COLUMN email_delivery_requests.cancel_reason IS
  'Why a queued request was cancelled before handoff: credential_expired (its credential expired), not_actionable (consumed, superseded, revoked, missing, or a suspended Organization''s invitation), or recipient_undeliverable (the recipient is on the Undeliverable Recipient List). credential_superseded and credential_revoked are admitted for compatibility but no current writer produces them.';
