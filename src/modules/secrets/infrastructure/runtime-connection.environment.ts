import {
  type SecretDocument,
  asDocument,
  assertOnlyFields,
  readUtf8File,
  requiredDocumentString,
} from '@/common/security/secret-document';

type RuntimeConnectionScope = 'production' | 'sandbox';
type ReadFile = (path: string) => string;

export interface RuntimeConnectionEnvironmentOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly target?: 'runtime' | 'operator';
  readonly readFile?: ReadFile;
}

export class RuntimeConnectionConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeConnectionConfigurationError';
  }
}

/**
 * Loads connection and sandbox signing material rendered by Vault Agent.
 *
 * The existing typed runtime-secret provider owns downstream credentials. This
 * loader covers the process-level settings needed before Nest wiring exists
 * (database, cache and email-rate Redis, and the sandbox assertion signer). Local
 * development remains compatible with the explicit .env source because an
 * absent connection file is a no-op.
 */
export function loadRuntimeConnectionEnvironment(
  options: RuntimeConnectionEnvironmentOptions,
): void {
  const env = options.env;
  const scope = resolveScope(env);
  // Migration processes (ADR-0246) mount only the owner bundle: fail closed
  // here when it is unreadable, and never fall back to the runtime URLs.
  const migrationPath = env['AIHUB_MIGRATION_SECRETS_FILE']?.trim();
  if (migrationPath !== undefined && migrationPath.length > 0) {
    loadMigrationEnvironment(env, scope, migrationPath, options.readFile);
    return;
  }
  if (scope === 'production') {
    delete env['AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY'];
    delete env['AIHUB_SANDBOX_ASSERTION_KID'];
  }

  const path = env['AIHUB_RUNTIME_CONNECTION_SECRETS_FILE']?.trim();
  if (path === undefined || path.length === 0) {
    return;
  }
  delete env['AIHUB_IDENTITY_CACHE_HMAC_KEY'];
  delete env['AIHUB_BREAKER_RECOVERY_REDIS_URL'];

  let raw: string;
  try {
    raw = (options.readFile ?? readUtf8File)(path);
  } catch {
    throw configurationError('runtime connection secret file cannot be read');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configurationError(
      'runtime connection secret file is not valid JSON',
    );
  }

  const root = asRecord(parsed, 'runtime connection secret document');
  assertAllowedKeys(
    root,
    ['database', 'redis', 'sandbox-assertion'],
    'runtime connection secret document',
  );

  const database = asRecord(root['database'], 'database runtime secret bundle');
  const redis = asRecord(root['redis'], 'Redis runtime secret bundle');
  assertAllowedKeys(
    database,
    [
      'url',
      'sandbox_url',
      'sandbox_control_plane_read_url',
      'email_send_budget_url',
      'pooler_url',
      'sandbox_pooler_url',
      'control_plane_pooler_url',
      'sandbox_control_plane_pooler_url',
      'control_plane_read_pooler_url',
      'sandbox_control_plane_read_pooler_url',
      'email_send_budget_pooler_url',
      'sandbox_email_send_budget_pooler_url',
    ],
    'database runtime secret bundle',
  );
  assertNoOtherTierField(scope, database, 'database', 'database.');
  assertNoOtherTierField(scope, redis, 'redis', 'redis.');
  if (scope === 'production' && root['sandbox-assertion'] !== undefined) {
    throw configurationError(
      'the Production realm carries a Sandbox field: sandbox-assertion',
    );
  }
  if (options.target === 'operator') {
    for (const [environment, key] of [
      ['production', 'url'],
      ['sandbox', 'sandbox_url'],
    ] as const) {
      const value = optionalRecordString(
        database,
        key,
        `${environment} runtime database URL`,
      );
      const name = `AIHUB_OPERATION_SUSPENSION_${environment.toUpperCase()}_DATABASE_URL`;
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
  }
  assertAllowedKeys(
    redis,
    [
      'url',
      'sandbox_url',
      'email_send_rate_url',
      'breaker_recovery_url',
      'identity_cache_hmac_key',
      'sandbox_identity_cache_hmac_key',
    ],
    'Redis runtime secret bundle',
  );

  const directDatabaseUrl = requiredRecordString(
    database,
    scope === 'sandbox' ? 'sandbox_url' : 'url',
    scope === 'sandbox' ? 'sandbox database URL' : 'database URL',
  );
  const trimmedControlPlaneDatabaseUrl =
    env['CONTROL_PLANE_DATABASE_URL']?.trim() ?? '';
  const directControlPlaneDatabaseUrl =
    trimmedControlPlaneDatabaseUrl === ''
      ? directDatabaseUrl
      : trimmedControlPlaneDatabaseUrl;
  const trimmedControlPlaneReadDatabaseUrl =
    env['CONTROL_PLANE_READ_DATABASE_URL']?.trim() ?? '';
  const directControlPlaneReadDatabaseUrl =
    scope === 'sandbox'
      ? requiredRecordString(
          database,
          'sandbox_control_plane_read_url',
          'sandbox control-plane read URL',
        )
      : trimmedControlPlaneReadDatabaseUrl === ''
        ? directControlPlaneDatabaseUrl
        : trimmedControlPlaneReadDatabaseUrl;
  const directEmailBudgetDatabaseUrl = requiredRecordString(
    database,
    'email_send_budget_url',
    'shared email daily budget database URL',
  );
  const poolerEnabled = parsePoolerEnabled(
    env['AIHUB_DATABASE_POOLER_ENABLED'],
  );
  const usePooler = poolerEnabled && options.target !== 'operator';

  env['DATABASE_URL'] = usePooler
    ? requiredRecordString(
        database,
        scope === 'sandbox' ? 'sandbox_pooler_url' : 'pooler_url',
        'PgBouncer runtime URL',
      )
    : directDatabaseUrl;
  env['CONTROL_PLANE_DATABASE_URL'] = usePooler
    ? requiredRecordString(
        database,
        scope === 'sandbox'
          ? 'sandbox_control_plane_pooler_url'
          : 'control_plane_pooler_url',
        'PgBouncer control-plane URL',
      )
    : directControlPlaneDatabaseUrl;
  env['CONTROL_PLANE_READ_DATABASE_URL'] = usePooler
    ? requiredRecordString(
        database,
        scope === 'sandbox'
          ? 'sandbox_control_plane_read_pooler_url'
          : 'control_plane_read_pooler_url',
        'PgBouncer control-plane read URL',
      )
    : directControlPlaneReadDatabaseUrl;
  env['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL'] = usePooler
    ? requiredRecordString(
        database,
        scope === 'sandbox'
          ? 'sandbox_email_send_budget_pooler_url'
          : 'email_send_budget_pooler_url',
        'PgBouncer email budget URL',
      )
    : directEmailBudgetDatabaseUrl;
  const emailWalPath = env['AIHUB_EMAIL_WAL_SECRETS_FILE']?.trim();
  if (emailWalPath !== undefined && emailWalPath !== '') {
    let emailWalRaw: string;
    try {
      emailWalRaw = (options.readFile ?? readUtf8File)(emailWalPath);
    } catch {
      throw configurationError('email WAL secret file cannot be read');
    }
    let emailWalParsed: unknown;
    try {
      emailWalParsed = JSON.parse(emailWalRaw);
    } catch {
      throw configurationError('email WAL secret file is not valid JSON');
    }
    const emailWal = asRecord(emailWalParsed, 'email WAL secret bundle');
    assertAllowedKeys(
      emailWal,
      ['email_wal_url', 'sandbox_email_wal_url'],
      'email WAL secret bundle',
    );
    assertNoOtherTierField(scope, emailWal, 'emailWal', 'email WAL ');
    env['AIHUB_EMAIL_WAL_DATABASE_URL'] = requiredRecordString(
      emailWal,
      scope === 'sandbox' ? 'sandbox_email_wal_url' : 'email_wal_url',
      scope === 'sandbox' ? 'sandbox email WAL URL' : 'email WAL URL',
    );
  }
  env['REDIS_URL'] = requiredRecordString(
    redis,
    scope === 'sandbox' ? 'sandbox_url' : 'url',
    scope === 'sandbox' ? 'sandbox Redis URL' : 'Redis URL',
  );
  const identityCacheHmacKey = optionalRecordString(
    redis,
    scope === 'sandbox'
      ? 'sandbox_identity_cache_hmac_key'
      : 'identity_cache_hmac_key',
    'identity cache HMAC key',
  );
  if (identityCacheHmacKey !== undefined) {
    env['AIHUB_IDENTITY_CACHE_HMAC_KEY'] = identityCacheHmacKey;
  }
  env['AIHUB_EMAIL_SEND_RATE_REDIS_URL'] = requiredRecordString(
    redis,
    'email_send_rate_url',
    'email send rate Redis URL',
  );
  const breakerRecoveryRedisUrl = optionalRecordString(
    redis,
    'breaker_recovery_url',
    'breaker recovery Redis URL',
  );
  applyOptionalEnvironmentValue(
    env,
    'AIHUB_BREAKER_RECOVERY_REDIS_URL',
    breakerRecoveryRedisUrl,
  );

  if (scope !== 'sandbox') return;

  const sandboxAssertion = root['sandbox-assertion'];
  if (sandboxAssertion === undefined) {
    return;
  }

  const assertion = asRecord(
    sandboxAssertion,
    'sandbox assertion runtime secret bundle',
  );
  assertAllowedKeys(
    assertion,
    ['private_key_pem', 'key_id'],
    'sandbox assertion runtime secret bundle',
  );
  env['AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY'] = requiredRecordString(
    assertion,
    'private_key_pem',
    'sandbox assertion private key',
  );
  env['AIHUB_SANDBOX_ASSERTION_KID'] = requiredRecordString(
    assertion,
    'key_id',
    'sandbox assertion key id',
  );
}

function loadMigrationEnvironment(
  env: NodeJS.ProcessEnv,
  scope: RuntimeConnectionScope,
  path: string,
  readFile: ReadFile | undefined,
): void {
  let raw: string;
  try {
    raw = (readFile ?? readUtf8File)(path);
  } catch {
    throw configurationError('migration secret file cannot be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configurationError('migration secret file is not valid JSON');
  }
  const root = asRecord(parsed, 'migration secret document');
  assertAllowedKeys(root, ['url', 'sandbox_url'], 'migration secret document');
  assertNoOtherTierField(scope, root, 'database', 'migration ');
  env['DATABASE_URL'] = requiredRecordString(
    root,
    scope === 'sandbox' ? 'sandbox_url' : 'url',
    scope === 'sandbox' ? 'sandbox migration URL' : 'migration URL',
  );
  // The tier proof in the entrypoint must see only this database: stale
  // runtime connections from the host environment are not the migration's.
  delete env['CONTROL_PLANE_DATABASE_URL'];
  delete env['CONTROL_PLANE_READ_DATABASE_URL'];
  delete env['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL'];
  delete env['AIHUB_EMAIL_WAL_DATABASE_URL'];
  delete env['REDIS_URL'];
  delete env['AIHUB_OPERATION_SUSPENSION_PRODUCTION_DATABASE_URL'];
  delete env['AIHUB_OPERATION_SUSPENSION_SANDBOX_DATABASE_URL'];
}

// The fields only the other tier reads. Each realm renders them as null, so a
// value here means the process mounted the other tier's realm (ADR-0244).
const OTHER_TIER_FIELDS = {
  sandbox: {
    tier: 'Production',
    database: [
      'url',
      'pooler_url',
      'control_plane_pooler_url',
      'control_plane_read_pooler_url',
      'email_send_budget_pooler_url',
    ],
    redis: ['url', 'identity_cache_hmac_key'],
    emailWal: ['email_wal_url'],
  },
  production: {
    tier: 'Sandbox',
    database: [
      'sandbox_url',
      'sandbox_control_plane_read_url',
      'sandbox_pooler_url',
      'sandbox_control_plane_pooler_url',
      'sandbox_control_plane_read_pooler_url',
      'sandbox_email_send_budget_pooler_url',
    ],
    redis: ['sandbox_url', 'sandbox_identity_cache_hmac_key'],
    emailWal: ['sandbox_email_wal_url'],
  },
} as const;

/** A process never holds the other Runtime tier's credential (ADR-0244). */
function assertNoOtherTierField(
  scope: RuntimeConnectionScope,
  record: SecretDocument,
  bundle: 'database' | 'redis' | 'emailWal',
  label: string,
): void {
  const other = OTHER_TIER_FIELDS[scope];
  for (const field of other[bundle]) {
    const value = record[field];
    if (value !== undefined && value !== null) {
      throw configurationError(
        `the ${scope === 'sandbox' ? 'Sandbox' : 'Production'} realm carries a ${other.tier} field: ${label}${field}`,
      );
    }
  }
}

function resolveScope(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): RuntimeConnectionScope {
  const rawScope = env['AIHUB_RUNTIME_DATABASE_SCOPE']?.trim();
  const nodeEnv = env['NODE_ENV']?.trim();
  const isDeployed = nodeEnv === 'production' || nodeEnv === 'staging';

  if (rawScope === undefined || rawScope.length === 0) {
    if (isDeployed) {
      throw configurationError(
        'AIHUB_RUNTIME_DATABASE_SCOPE is required in deployed modes',
      );
    }
    return 'production';
  }

  const scope = rawScope;
  if (scope !== 'production' && scope !== 'sandbox') {
    throw configurationError('AIHUB_RUNTIME_DATABASE_SCOPE is invalid');
  }
  return scope;
}

function parsePoolerEnabled(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  const normalized = trimmed === '' ? 'false' : trimmed;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw configurationError('AIHUB_DATABASE_POOLER_ENABLED is invalid');
}

function configurationError(
  message: string,
): RuntimeConnectionConfigurationError {
  return new RuntimeConnectionConfigurationError(message);
}

function asRecord(value: unknown, label: string): SecretDocument {
  return asDocument(value, label, configurationError);
}

function assertAllowedKeys(
  record: SecretDocument,
  allowedKeys: readonly string[],
  label: string,
): void {
  assertOnlyFields(record, allowedKeys, label, configurationError);
}

function requiredRecordString(
  record: SecretDocument,
  key: string,
  label: string,
): string {
  return requiredDocumentString(
    record,
    key,
    `required runtime connection is missing: ${label}`,
    configurationError,
  );
}

function optionalRecordString(
  record: SecretDocument,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  // A realm renders the other tier's fields as null: absent, not invalid.
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw configurationError(
      `optional runtime connection is invalid: ${label}`,
    );
  }
  return value;
}

function applyOptionalEnvironmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined) env[name] = value;
}
