-- Customer End-User erasure workflow (#2259, ADR-0231).
CREATE TABLE end_user_erasure_workflows (
  operation_id     text PRIMARY KEY,
  organization_id  text NOT NULL,
  end_user_id      text NOT NULL,
  status           text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'action_required', 'completed', 'abandoned')),
  reason           text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  requested_by     text NOT NULL,
  fence_started_at timestamptz(6) NOT NULL DEFAULT now(),
  created_at       timestamptz(6) NOT NULL DEFAULT now(),
  updated_at       timestamptz(6) NOT NULL DEFAULT now(),
  completed_at     timestamptz(6),
  -- The audited early release (ADR-0231): who stopped automatic retries, and why.
  abandon_actor    text,
  abandon_reason   text,
  resume_actor     text,
  resume_reason    text
);
CREATE UNIQUE INDEX end_user_erasure_workflows_active_subject_key
  ON end_user_erasure_workflows (organization_id, end_user_id)
  WHERE status IN ('in_progress', 'action_required');

CREATE TABLE end_user_erasure_steps (
  operation_id        text NOT NULL,
  CONSTRAINT end_user_erasure_steps_workflow_fk
    FOREIGN KEY (operation_id) REFERENCES end_user_erasure_workflows (operation_id)
    ON DELETE CASCADE,
  environment         text NOT NULL CHECK (environment IN ('production', 'sandbox', 'control_plane')),
  step_name           text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'unresolved', 'action_required', 'held')),
  attempts            integer NOT NULL DEFAULT 0, -- squawk-ignore prefer-bigint-over-int -- bounded recovery attempt count; approved: #2259
  last_error_code     text,
  completion_evidence jsonb,
  cursor              jsonb,
  claim_token         bigint NOT NULL DEFAULT 0,
  claimed_by          text,
  lease_expires_at    timestamptz(6),
  not_before          timestamptz(6),
  created_at          timestamptz(6) NOT NULL DEFAULT now(),
  updated_at          timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, environment, step_name)
);
CREATE INDEX end_user_erasure_steps_runnable_idx
  ON end_user_erasure_steps (environment, status, lease_expires_at);

ALTER TABLE idempotency_records ADD COLUMN end_user_id text;
-- squawk-ignore require-concurrent-index-creation -- transactional migration runner; new nullable column has no rows yet; approved: #2259
CREATE INDEX idempotency_records_subject_idx
  ON idempotency_records (organization_id, end_user_id)
  WHERE end_user_id IS NOT NULL;

-- usage_records is append-only for the runtime role (#393). This one function
-- removes the End-User association while preserving the billing row (ADR-0231 D7).
CREATE OR REPLACE FUNCTION public.anonymize_usage_actor(
  p_organization_id text,
  p_end_user_id text,
  p_batch_size integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  anonymized integer;
BEGIN
  WITH candidates AS (
    SELECT candidate.request_id
    FROM public.usage_records AS candidate
    WHERE candidate.organization_id = p_organization_id
      AND candidate.actor_id = p_end_user_id
    ORDER BY candidate.created_at, candidate.request_id
    LIMIT p_batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.usage_records AS usage_record
  SET actor_id = NULL
  FROM candidates
  WHERE usage_record.request_id = candidates.request_id
    AND usage_record.organization_id = p_organization_id
    AND usage_record.actor_id = p_end_user_id;

  GET DIAGNOSTICS anonymized = ROW_COUNT;
  RETURN anonymized;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.anonymize_usage_actor(text, text, integer) FROM PUBLIC;
