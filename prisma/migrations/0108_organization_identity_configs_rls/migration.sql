CREATE FUNCTION public.aihub_current_organization()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $function$
DECLARE
  organization text;
BEGIN
  organization := pg_catalog.current_setting('aihub.organization_id', true);
  IF organization IS NULL OR organization = '' THEN
    RAISE EXCEPTION 'Organization context is not set'
      USING ERRCODE = '22023';
  END IF;
  RETURN organization;
END
$function$;

REVOKE ALL ON FUNCTION public.aihub_current_organization() FROM PUBLIC;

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
        'GRANT EXECUTE ON FUNCTION public.aihub_current_organization() TO %I',
        role_name
      );
    END IF;
  END LOOP;
END
$migration$;

CREATE POLICY organization_identity_configs_tenant_isolation
  ON public.organization_identity_configs
  FOR ALL
  USING (organization_id = public.aihub_current_organization())
  WITH CHECK (organization_id = public.aihub_current_organization());

ALTER TABLE public.organization_identity_configs ENABLE ROW LEVEL SECURITY;
