-- Undelivered responses (#406, ADR-0258): one append-only row beside the
-- usage record for a billed request whose connection closed before the reply
-- finished sending. `usage_records` is never edited (#393); provisioning
-- revokes UPDATE/DELETE/TRUNCATE from the runtime roles, so this table is
-- insert-only for the application. Retention follows `usage_records`
-- (13 calendar months), enforced by the SECURITY DEFINER prune function
-- below, mirroring migration 0095.

CREATE TABLE public.undelivered_responses (
  request_id      text PRIMARY KEY,
  organization_id text NOT NULL,
  operation       text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- squawk-ignore require-concurrent-index-creation -- new empty table inside the transactional migration runner; approved: #406
CREATE INDEX undelivered_org_time_idx
  ON public.undelivered_responses (organization_id, created_at DESC);

-- squawk-ignore require-concurrent-index-creation -- new empty table inside the transactional migration runner; approved: #406
CREATE INDEX undelivered_created_brin
  ON public.undelivered_responses USING BRIN (created_at);

CREATE OR REPLACE FUNCTION public.prune_expired_undelivered_responses(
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
    FROM public.undelivered_responses AS candidate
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
  DELETE FROM public.undelivered_responses AS undelivered_response
  USING candidates
  WHERE undelivered_response.request_id = candidates.request_id
  RETURNING undelivered_response.created_at, undelivered_response.request_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prune_expired_undelivered_responses(integer, timestamptz, text) FROM PUBLIC;
