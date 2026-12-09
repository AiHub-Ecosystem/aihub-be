-- Append-only tables (#298/#393): the runtime role keeps INSERT/SELECT only, so
-- the two permitted mutations run as SECURITY DEFINER functions owned by the
-- migration (owner) role. This migration names no role; provisioning grants
-- EXECUTE to the runtime role.

CREATE OR REPLACE FUNCTION public.redact_account_audit_events(
  p_emails text[],
  p_user_account_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  labels_updated integer;
  transfer_details_updated integer;
BEGIN
  IF p_emails IS NOT NULL AND COALESCE(array_length(p_emails, 1), 0) > 0 THEN
    PERFORM invitation.id
    FROM public.organization_invitations AS invitation
    WHERE invitation.email = ANY (p_emails)
    ORDER BY invitation.id
    FOR UPDATE;
  END IF;

  PERFORM event.id
  FROM public.organization_audit_events AS event
  WHERE (
      event.target_label IS NOT NULL
      AND ((event.target_type = 'membership' AND event.target_id = p_user_account_id)
        OR (event.target_type = 'invitation' AND EXISTS (
          SELECT 1
          FROM public.organization_invitations AS invitation
          WHERE invitation.email = ANY (p_emails)
            AND invitation.organization_id = event.organization_id
            AND invitation.id = event.target_id
        )))
    )
    OR (
      event.actor_user_account_id = p_user_account_id
      AND event.action = 'membership.owner_transferred'
      AND jsonb_typeof(event.detail) = 'object'
      AND event.detail ? 'previousOwnerUsername'
    )
  ORDER BY event.id
  FOR UPDATE;

  UPDATE public.organization_audit_events AS event
  SET target_label = NULL
  WHERE event.target_label IS NOT NULL
    AND ((event.target_type = 'membership' AND event.target_id = p_user_account_id)
      OR (event.target_type = 'invitation' AND EXISTS (
        SELECT 1
        FROM public.organization_invitations AS invitation
        WHERE invitation.email = ANY (p_emails)
          AND invitation.organization_id = event.organization_id
          AND invitation.id = event.target_id
      )));

  GET DIAGNOSTICS labels_updated = ROW_COUNT;

  UPDATE public.organization_audit_events AS event
  SET detail = event.detail - 'previousOwnerUsername'
  WHERE event.actor_user_account_id = p_user_account_id
    AND event.action = 'membership.owner_transferred'
    AND jsonb_typeof(event.detail) = 'object'
    AND event.detail ? 'previousOwnerUsername';

  GET DIAGNOSTICS transfer_details_updated = ROW_COUNT;

  RETURN labels_updated + transfer_details_updated;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.prune_expired_usage_records(
  p_batch_size integer,
  p_after_created_at timestamptz DEFAULT NULL,
  p_after_request_id text DEFAULT NULL
)
RETURNS TABLE (created_at timestamptz, request_id text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  retention_cutoff timestamptz;
BEGIN
  -- 13 calendar months before now (UTC), as calculateUsageRetentionCutoff
  -- computes it: PostgreSQL month arithmetic clamps the day to the target
  -- month's last day, matching the month-anchored helper.
  retention_cutoff :=
    ((clock_timestamp() AT TIME ZONE 'UTC') - interval '13 months')
    AT TIME ZONE 'UTC';

  RETURN QUERY
  WITH candidates AS (
    SELECT candidate.request_id, candidate.created_at
    FROM public.usage_records AS candidate
    WHERE candidate.created_at < retention_cutoff
      AND (
        p_after_created_at IS NULL
        OR (candidate.created_at, candidate.request_id)
            > (p_after_created_at, p_after_request_id)
      )
    ORDER BY candidate.created_at, candidate.request_id
    LIMIT p_batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.usage_records AS usage_record
  USING candidates
  WHERE usage_record.request_id = candidates.request_id
  RETURNING usage_record.created_at, usage_record.request_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) FROM PUBLIC;
