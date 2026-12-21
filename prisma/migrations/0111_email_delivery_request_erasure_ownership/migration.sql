-- Account erasure scans only its own queued email instead of every queued row
-- (#2365). The ownership key is nullable because invitation and notification
-- rows may belong to no single AIHUB User Account.
ALTER TABLE email_delivery_requests
  ADD COLUMN user_account_id text;

-- Rows written before this migration keep NULL and remain reachable by the
-- payload-based erasure fallback until they drain.
CREATE INDEX email_delivery_requests_user_account_status_idx -- squawk-ignore require-concurrent-index-creation -- in-transaction migration runner; approved: #2365
  ON email_delivery_requests (user_account_id, status);

-- Kinds that carry no account key are matched by kind and the erasure cursor.
CREATE INDEX email_delivery_requests_kind_created_idx -- squawk-ignore require-concurrent-index-creation -- in-transaction migration runner; approved: #2365
  ON email_delivery_requests (kind, created_at);
