CREATE TABLE legal_acceptances (
  id text PRIMARY KEY CHECK (id ~ '^lac_[0-9A-HJKMNP-TV-Z]{26}$'),
  user_account_id text NOT NULL REFERENCES user_accounts(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  organization_id text NULL REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  scope text NOT NULL CHECK (scope IN ('account', 'organization')),
  document_kind text NOT NULL CHECK (document_kind IN ('terms_of_service', 'privacy_policy')),
  document_version text NOT NULL CHECK (document_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  accepted_at timestamptz(6) NOT NULL,
  CHECK ((scope = 'account' AND organization_id IS NULL) OR (scope = 'organization' AND organization_id IS NOT NULL AND document_kind = 'terms_of_service'))
);

CREATE INDEX legal_acceptances_account_idx
  ON legal_acceptances (user_account_id, scope, document_kind, accepted_at DESC, id DESC);
CREATE INDEX legal_acceptances_organization_idx
  ON legal_acceptances (organization_id, accepted_at DESC, id DESC)
  WHERE organization_id IS NOT NULL;

CREATE FUNCTION legal_acceptances_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'legal_acceptances is append-only';
END;
$$;

CREATE TRIGGER legal_acceptances_append_only
  BEFORE UPDATE OR DELETE ON legal_acceptances
  FOR EACH ROW
  EXECUTE FUNCTION legal_acceptances_append_only();
