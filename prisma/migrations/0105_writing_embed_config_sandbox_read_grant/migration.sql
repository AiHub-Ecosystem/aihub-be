-- Writing embed configurations (#2412 follow-up): the sandbox tier reads
-- embed configurations from the production control plane through
-- aihub_sandbox_reader (ADR-0254 decision 19), but 0101 granted that role
-- nothing, so sandbox embed entry reads failed with permission denied.
--
-- Compatibility: grant only; no schema change.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_reader') THEN
    GRANT SELECT ON writing_embed_configs TO aihub_sandbox_reader;
  END IF;
END;
$$;
