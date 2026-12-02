BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

WITH candidates AS (
  SELECT event.id,
    coalesce(target.status = 'closed' AND event.target_label IS NOT NULL, false)
      AS redact_label
  FROM organization_audit_events AS event
  JOIN user_accounts AS actor ON actor.id = event.actor_user_account_id
  LEFT JOIN user_accounts AS target
    ON event.target_type = 'membership' AND target.id = event.target_id
  WHERE (target.status = 'closed' AND event.target_label IS NOT NULL)
     OR (actor.status = 'closed'
      AND event.action = 'membership.owner_transferred'
      AND jsonb_typeof(event.detail) = 'object'
      AND event.detail ? 'previousOwnerUsername')
  ORDER BY event.id
  LIMIT 250
  FOR UPDATE OF event SKIP LOCKED
), redacted AS (
  UPDATE organization_audit_events AS event
  SET target_label = CASE WHEN candidates.redact_label THEN NULL ELSE event.target_label END,
    detail = CASE WHEN candidates.redact_label
      THEN event.detail ELSE event.detail - 'previousOwnerUsername' END
  FROM candidates
  WHERE event.id = candidates.id
  RETURNING candidates.redact_label
)
SELECT
  count(*) FILTER (WHERE redact_label) AS membership_labels_redacted,
  count(*) FILTER (WHERE NOT redact_label) AS transfer_details_redacted
FROM redacted;

COMMIT;
