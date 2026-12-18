CREATE FUNCTION public.organization_identity_readiness_for_account(
  p_user_account_id text
)
RETURNS TABLE (organization_id text, status text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT membership.organization_id, identity_config.status
  FROM public.organization_members AS membership
  LEFT JOIN public.organization_identity_configs AS identity_config
    ON identity_config.organization_id = membership.organization_id
  WHERE membership.user_account_id = p_user_account_id
    AND membership.status = 'active'
$function$;

REVOKE ALL ON FUNCTION public.organization_identity_readiness_for_account(text)
  FROM PUBLIC;

DO $migration$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'aihub_production_runtime',
    'aihub_sandbox_runtime',
    'aihub_sandbox_reader'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION public.organization_identity_readiness_for_account(text) TO %I',
        role_name
      );
    END IF;
  END LOOP;
END
$migration$;
