SELECT count(*) AS remaining
FROM organization_audit_events AS event
JOIN user_accounts AS actor ON actor.id = event.actor_user_account_id
LEFT JOIN user_accounts AS target
  ON event.target_type = 'membership' AND target.id = event.target_id
WHERE (target.status = 'closed' AND event.target_label IS NOT NULL)
   OR (actor.status = 'closed'
    AND event.action = 'membership.owner_transferred'
    AND jsonb_typeof(event.detail) = 'object'
    AND event.detail ? 'previousOwnerUsername');
