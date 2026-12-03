-- Correlates an accepted Email Delivery Request with the opaque identifier
-- assigned by the provider. Existing and malformed responses remain NULL.
ALTER TABLE email_delivery_requests
  ADD COLUMN provider_message_id text;

CREATE UNIQUE INDEX email_delivery_requests_provider_message_id_key -- squawk-ignore require-concurrent-index-creation -- in-transaction migration runner; approved: #2238
  ON email_delivery_requests (provider_message_id);
