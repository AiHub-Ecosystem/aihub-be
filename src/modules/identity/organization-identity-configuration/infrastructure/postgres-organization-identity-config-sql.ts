const ACTIVE_CONFIG_COLUMNS_SQL = `
  organization_id AS "organizationId",
  issuer,
  jwks_url AS "jwksUrl",
  public_keys_jwks AS "publicKeysJwks",
  allowed_algorithms AS "allowedAlgorithms",
  max_assertion_ttl_seconds AS "maxAssertionTtlSeconds",
  status,
  jwks_cache_version AS "jwksCacheVersion"
`;

export const STORED_CONFIG_COLUMNS_SQL = `${ACTIVE_CONFIG_COLUMNS_SQL},
  updated_at AS "updatedAt",
  revision
`;

// The same columns, selected through the generated client. The upsert below
// cannot be expressed there, so its `RETURNING` list stays SQL under the same
// field names and one mapper reads both.
export const ACTIVE_CONFIG_SELECT = {
  organizationId: true,
  issuer: true,
  jwksUrl: true,
  publicKeysJwks: true,
  allowedAlgorithms: true,
  maxAssertionTtlSeconds: true,
  status: true,
  jwksCacheVersion: true,
} as const;

export const STORED_CONFIG_SELECT = {
  ...ACTIVE_CONFIG_SELECT,
  updatedAt: true,
  revision: true,
} as const;

const INSERT_CONFIG_SQL = `
  INSERT INTO organization_identity_configs (
    organization_id, issuer, jwks_url, public_keys_jwks,
    allowed_algorithms, max_assertion_ttl_seconds, status, issuer_claimed
  ) VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6, COALESCE($7::text, 'active'), $8::boolean)
`;

// A create-only write (`If-None-Match: *`) never updates: an existing row,
// whoever wrote it, leaves nothing returned.
export const INSERT_CONFIG_IF_ABSENT_SQL = `${INSERT_CONFIG_SQL}
  ON CONFLICT (organization_id) DO NOTHING
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

// Locks the row for the rest of the transaction, so the operator CLI cannot
// change it between the comparison and the write.
export const SELECT_CONFIG_REVISION_FOR_UPDATE_SQL = `
  SELECT revision FROM organization_identity_configs
  WHERE organization_id = $1
  FOR UPDATE
`;

// The columns compared below are the ones trigger
// `organization_identity_configs_bump_revision` (migration 0056) raises the
// revision for. An omitted status preserves the operator's choice on owner saves.
export const INSERT_OR_UPDATE_CONFIG_SQL = `${INSERT_CONFIG_SQL}
  ON CONFLICT (organization_id) DO UPDATE SET
    issuer = EXCLUDED.issuer,
    jwks_url = EXCLUDED.jwks_url,
    public_keys_jwks = EXCLUDED.public_keys_jwks,
    allowed_algorithms = EXCLUDED.allowed_algorithms,
    max_assertion_ttl_seconds = EXCLUDED.max_assertion_ttl_seconds,
    status = COALESCE($7::text, organization_identity_configs.status),
    issuer_claimed = CASE WHEN $8::boolean THEN true ELSE organization_identity_configs.issuer_claimed END,
    jwks_cache_version = organization_identity_configs.jwks_cache_version + 1
  WHERE (
    organization_identity_configs.issuer,
    organization_identity_configs.jwks_url,
    organization_identity_configs.public_keys_jwks,
    organization_identity_configs.allowed_algorithms,
    organization_identity_configs.max_assertion_ttl_seconds,
    organization_identity_configs.status,
    organization_identity_configs.issuer_claimed
  ) IS DISTINCT FROM (
    EXCLUDED.issuer,
    EXCLUDED.jwks_url,
    EXCLUDED.public_keys_jwks,
    EXCLUDED.allowed_algorithms,
    EXCLUDED.max_assertion_ttl_seconds,
    COALESCE($7::text, organization_identity_configs.status),
    CASE WHEN $8::boolean THEN true ELSE organization_identity_configs.issuer_claimed END
  )
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

// An identical save still invalidates remote JWKS, so fence Redis replays durably.
export const ADVANCE_UNCHANGED_JWKS_CACHE_VERSION_SQL = `
  UPDATE organization_identity_configs
  SET jwks_cache_version = jwks_cache_version + 1
  WHERE organization_id = $1
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;
