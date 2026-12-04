-- Retained metadata for verified Resend webhook deliveries (#2239).
-- Recipient and raw payload are deliberately excluded. Provider-message
-- correlation joins this table to email_delivery_requests at read time.
CREATE TABLE resend_webhook_events (
  svix_id      text        PRIMARY KEY CHECK (char_length(svix_id) BETWEEN 1 AND 256),
  email_id     text        CHECK (email_id IS NULL OR char_length(email_id) BETWEEN 1 AND 256),
  event_type   text        NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 128),
  bounce_type  text        CHECK (bounce_type IS NULL OR char_length(bounce_type) BETWEEN 1 AND 128),
  occurred_at  timestamptz,
  received_at  timestamptz NOT NULL
);

CREATE INDEX resend_webhook_events_email_id_idx
  ON resend_webhook_events (email_id);

CREATE INDEX resend_webhook_events_received_at_idx
  ON resend_webhook_events (received_at);
