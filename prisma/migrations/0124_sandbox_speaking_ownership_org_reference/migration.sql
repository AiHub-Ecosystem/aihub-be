-- Sandbox Speaking ownership rows live outside the control plane database, so
-- their Organization IDs intentionally have no local organizations row to reference.
ALTER TABLE speaking_v2_result_ownership
  -- squawk-ignore ban-drop-constraint, dropping-foreign-key-constraint -- Sandbox has no organizations rows (matches 0023 and 0026); runner sets lock_timeout=30s and statement_timeout=300s; approved: #2722
  DROP CONSTRAINT IF EXISTS speaking_v2_result_ownership_organization_id_fkey;
