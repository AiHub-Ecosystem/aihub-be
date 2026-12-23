-- Let the Sandbox tier read the erasure fence and run its own erasure steps
-- through its existing control-plane login (#2259, ADR-0231). The login may
-- change only Sandbox steps, and may complete a workflow only once every step
-- is complete, so a compromised Sandbox cannot lift the fence early or touch
-- Production steps. Every other role keeps its current access, which also keeps
-- the previous release working on this schema.
CREATE POLICY end_user_erasure_steps_access
  ON public.end_user_erasure_steps
  FOR ALL
  USING (true)
  WITH CHECK (true);

CREATE POLICY end_user_erasure_steps_sandbox_update
  ON public.end_user_erasure_steps
  AS RESTRICTIVE
  FOR UPDATE
  USING (current_user <> 'aihub_sandbox_reader' OR environment = 'sandbox')
  WITH CHECK (current_user <> 'aihub_sandbox_reader' OR environment = 'sandbox');

CREATE POLICY end_user_erasure_workflows_access
  ON public.end_user_erasure_workflows
  FOR ALL
  USING (true)
  WITH CHECK (true);

CREATE POLICY end_user_erasure_workflows_sandbox_update
  ON public.end_user_erasure_workflows
  AS RESTRICTIVE
  FOR UPDATE
  USING (
    current_user <> 'aihub_sandbox_reader'
    OR status IN ('in_progress', 'action_required')
  )
  WITH CHECK (
    current_user <> 'aihub_sandbox_reader'
    OR status IN ('in_progress', 'action_required')
    OR (
      status = 'completed'
      AND NOT EXISTS (
        SELECT 1 FROM public.end_user_erasure_steps AS step
        WHERE step.operation_id = end_user_erasure_workflows.operation_id
          AND step.status <> 'completed'
      )
    )
  );

ALTER TABLE public.end_user_erasure_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.end_user_erasure_workflows ENABLE ROW LEVEL SECURITY;

-- ops/postgres/provision-roles.sql applies the same grants to a new instance.
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'aihub_sandbox_reader'
  ) THEN
    GRANT SELECT (operation_id, organization_id, end_user_id, status,
                  fence_started_at, created_at, completed_at),
          UPDATE (status, completed_at, updated_at)
      ON public.end_user_erasure_workflows TO aihub_sandbox_reader;
    GRANT SELECT,
          UPDATE (status, attempts, last_error_code, completion_evidence,
                  cursor, claim_token, claimed_by, lease_expires_at,
                  not_before, updated_at)
      ON public.end_user_erasure_steps TO aihub_sandbox_reader;
  END IF;
END
$migration$;
