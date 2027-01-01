const { createHash } = require('node:crypto');
const {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { hostname: osHostname, tmpdir } = require('node:os');
const path = require('node:path');

/** @typedef {'production' | 'sandbox' | 'test' | 'unknown'} OperatorDeployment */
/** @typedef {'process' | 'database'} MaintenanceClockSource */
/** @typedef {{ now: Date; source: MaintenanceClockSource }} MaintenanceClock */
/** @typedef {{ command: string; action: string; inputs: Record<string, string>; target?: string }} OperatorMutationPreview */

/** @type {ReadonlyMap<string, OperatorDeployment>} */
const DEPLOYMENT_BY_DATABASE = new Map([
  ['aihub', 'production'],
  ['aihub_sandbox', 'sandbox'],
  ['aihub_db_lane', 'test'],
  ['aihub_sandbox_db_lane', 'test'],
  ['aihub_tenant_isolation_lane', 'test'],
  ['aihub_benchmark', 'test'],
]);

/**
 * The safety tables below are guarded exhaustively against the commands
 * routed in cli.mjs by cli-options.spec.ts: adding or removing a routed
 * command requires declaring its options here, and stating explicitly
 * whether it mutates, previews, needs the control-plane database, and
 * handles `--dry-run` natively.
 * @type {Readonly<Record<string, readonly [string, (string | undefined)?]>>}
 */
const MUTATION_ACTIONS = {
  'org:create': ['create an organization', 'name'],
  'key:create': ['create an API key', 'org'],
  'key:revoke': ['revoke an API key', 'key'],
  'identity:set': ['replace an organization identity configuration', 'org'],
  'identity:release': ['release an organization identity issuer', 'org'],
  'idempotency:cleanup': ['delete expired idempotency records'],
  'quota:reconcile': ['reconcile quota counters', 'month'],
  'org:suspend': ['suspend an organization', 'org'],
  'org:restore': ['restore an organization', 'org'],
  'org:grant-entitlement': ['grant an organization entitlement', 'org'],
  'org:set-terms': ['change the commercial terms of an organization', 'org'],
  'org:attach-owner': ['attach the first organization owner', 'org'],
  'avatar:sweep': ['delete eligible orphaned avatar objects'],
  'avatar:recover': ['recover a reviewed Avatar backlog'],
  'speaking:audio-upload-sweep': ['delete eligible speaking audio objects'],
  'registrations:sweep': ['expire unverified registrations'],
  'notifications:sweep': ['create notifications for expiring API keys'],
  'writing:chart-upload-sweep': ['delete eligible writing chart objects'],
  'writing:chart-revoke': ['revoke a published writing chart', 'url'],
  'writing:practice-dev-pause': ['pause Sandbox Writing Dev dispatch'],
  'writing:practice-dev-resume': ['resume Sandbox Writing Dev dispatch'],
  'writing:embed-origin-add': ['add a Writing embed origin', 'org'],
  'writing:embed-origin-remove': ['remove a Writing embed origin', 'org'],
  'operation:suspend': ['suspend one model-metered Operation ID', 'operation'],
  'operation:resume': ['resume one model-metered Operation ID', 'operation'],
  'usage:prune': ['delete usage and dispatch evidence past retention'],
  'billing:adjust': ['record a billing adjustment', 'id'],
  'billing:statement': ['close a billing month', 'month'],
  'user:disable': ['disable a user account and end all its sessions', 'user'],
  'user:restore': ['restore a user account to active', 'user'],
  'user:resend-verification': [
    'reopen verification for a disabled unverified account and send a new link',
    'user',
  ],
  'user:verification-report': [
    'list active accounts without Email Verification Proof',
  ],
  'user:close': [
    'close a user account and begin personal data erasure',
    'user',
  ],
  'user:erase': ['erase personal data from a closed user account', 'user'],
  'end-user:erase': ['start erasing one customer end user', 'organization'],
  'end-user:erase-resume': ['resume an end-user erasure'],
  'end-user:erase-abandon': ['abandon an end-user erasure'],
  'end-user:erase-sweep': ['run the end-user erasure sweep'],
  'session:revoke-all-refresh': [
    'revoke all refresh and web sessions for all accounts',
  ],
  'token:invalidate-all': [
    'invalidate every outstanding password-reset, verification and invitation token',
  ],
  'identity:cache-purge': [
    'purge Redis identity caches (API-key, miss, tombstone and JWKS entries)',
  ],
  'restore:evidence': [
    'capture, check or conservatively recover restore lost-window evidence',
    'baseline',
  ],
  'email:restore-recover': [
    'resolve the restored email outbox before dispatch resumes',
    'restore-point',
  ],
  'restore:reapply': ['reapply shipped Security journal acts', 'since'],
  'email:undeliverable:remove': [
    'remove an Undeliverable Recipient listing',
    'id',
  ],
  'mfa:reseal': ['re-seal TOTP factors under the current MFA key'],
  'email:undeliverable:rekey': [
    're-key active Undeliverable Recipient listings under the current Email Outbox key',
    'to-key',
  ],
};
/** @type {Readonly<Record<string, readonly string[]>>} */
const MUTATION_PREVIEW_OPTIONS = {
  'org:create': [
    'name',
    'entitlements',
    'rate-limit-rpm',
    'max-concurrent',
    'monthly-quota',
    'hard-stop',
  ],
  'key:create': ['org', 'name', 'scopes', 'envs', 'internal', 'actor'],
  'key:revoke': ['key', 'actor'],
  'identity:set': [
    'org',
    'actor',
    'expect-revision',
    'issuer',
    'jwks-url',
    'allowed-algorithms',
    'max-assertion-ttl-seconds',
    'status',
  ],
  'identity:release': ['org', 'actor'],
  'idempotency:cleanup': [],
  'avatar:recover': ['reviewed'],
  'quota:reconcile': ['month', 'never-lower'],
  'org:suspend': ['org', 'actor'],
  'org:restore': ['org', 'actor'],
  'org:grant-entitlement': ['org', 'entitlement', 'actor'],
  'org:set-terms': [
    'org',
    'actor',
    'entitlements',
    'rate-limit-rpm',
    'max-concurrent',
    'monthly-quota',
    'hard-stop',
  ],
  'org:attach-owner': ['org', 'owner', 'actor'],
  'avatar:sweep': [],
  'speaking:audio-upload-sweep': [],
  'registrations:sweep': [],
  'notifications:sweep': [],
  'writing:chart-upload-sweep': [],
  'writing:chart-revoke': ['url', 'actor'],
  'writing:practice-dev-pause': [],
  'writing:practice-dev-resume': [],
  'writing:embed-origin-add': ['org', 'environment', 'origin', 'actor'],
  'writing:embed-origin-remove': ['org', 'environment', 'origin', 'actor'],
  'operation:suspend': ['operation', 'environment', 'actor'],
  'operation:resume': ['operation', 'environment', 'actor'],
  'usage:prune': ['baseline'],
  'billing:adjust': [
    'id',
    'org',
    'month',
    'operation',
    'requests',
    'request-ids',
    'period-from',
    'period-to',
    'actor',
    'baseline',
  ],
  'billing:statement': ['month', 'org', 'close', 'actor', 'baseline'],
  'user:disable': ['user', 'actor'],
  'user:restore': ['user', 'actor'],
  'user:resend-verification': ['user', 'actor'],
  'user:verification-report': ['actor'],
  'user:close': ['user', 'actor', 'reason'],
  'user:erase': ['user', 'reviewed'],
  'session:revoke-all-refresh': ['actor'],
  'token:invalidate-all': ['actor'],
  'identity:cache-purge': ['actor'],
  'restore:evidence': [
    'actor',
    'capture',
    'check',
    'apply',
    'out',
    'baseline',
    'restore-point',
    'source',
    'dump',
    'scratch-database',
    'scratch-database-url-file',
    'acknowledge-dump-source',
    'dump-source-reason',
    'admission-policy',
    'waiver',
    'waiver-reason',
  ],
  'email:restore-recover': [
    'actor',
    'apply',
    'discard-missing-key',
    'restore-point',
  ],
  'restore:reapply': ['actor', 'since', 'apply', 'allow-empty'],
  'end-user:erase': ['organization', 'end-user', 'reason', 'actor', 'reviewed'],
  'end-user:erase-resume': ['organization', 'end-user', 'actor', 'reason'],
  'end-user:erase-abandon': ['organization', 'end-user', 'reason', 'actor'],
  'end-user:erase-sweep': [],
  'email:undeliverable:remove': ['id', 'reason'],
  'mfa:reseal': ['deployment', 'batch-size'],
  'email:undeliverable:rekey': ['to-key'],
};
/**
 * Options each Operator command accepts, beyond the `--target` / `--dry-run`
 * pair that `prepareOperatorMutation` consumes. Unknown (including
 * case-variant) names are usage errors, so a mistyped option never silently
 * falls back to a default.
 */
const COMMAND_OPTIONS = {
  'org:create': [
    'name',
    'entitlements',
    'rate-limit-rpm',
    'max-concurrent',
    'monthly-quota',
    'hard-stop',
  ],
  'key:create': ['org', 'actor', 'name', 'scopes', 'envs', 'internal'],
  'key:revoke': ['key', 'actor'],
  'identity:set': [
    'org',
    'actor',
    'expect-revision',
    'status',
    'issuer',
    'jwks-url',
    'public-keys-file',
    'allowed-algorithms',
    'max-assertion-ttl-seconds',
  ],
  'identity:release': ['org', 'actor'],
  'idempotency:cleanup': [],
  'avatar:recover': ['reviewed'],
  'quota:reconcile': ['month', 'never-lower'],
  'redis:ttl-audit': [],
  'org:suspend': ['org', 'actor'],
  'org:restore': ['org', 'actor'],
  'org:grant-entitlement': ['org', 'actor', 'entitlement'],
  'org:set-terms': [
    'org',
    'actor',
    'entitlements',
    'rate-limit-rpm',
    'max-concurrent',
    'monthly-quota',
    'hard-stop',
  ],
  'org:attach-owner': ['org', 'owner', 'actor'],
  'avatar:sweep': [],
  'speaking:audio-upload-sweep': [],
  'registrations:sweep': [],
  'notifications:sweep': [],
  'writing:chart-upload-sweep': [],
  'writing:chart-revoke': ['url', 'actor'],
  'writing:practice-dev-pause': [],
  'writing:practice-dev-resume': [],
  'writing:embed-origin-add': ['org', 'environment', 'origin', 'actor'],
  'writing:embed-origin-remove': ['org', 'environment', 'origin', 'actor'],
  'writing:embed-origin-list': ['org', 'environment'],
  'operation:suspend': ['operation', 'environment', 'actor', 'reason'],
  'operation:resume': ['operation', 'environment', 'actor', 'reason'],
  'usage:prune': ['baseline'],
  'usage:report': ['from', 'to'],
  'usage:major-report': ['from', 'to'],
  'billing:statement': ['month', 'org', 'close', 'actor', 'baseline'],
  'billing:adjust': [
    'id',
    'org',
    'month',
    'operation',
    'requests',
    'reason',
    'actor',
    'request-ids',
    'period-from',
    'period-to',
    'baseline',
  ],
  'user:disable': ['user', 'actor'],
  'user:restore': ['user', 'actor'],
  'user:resend-verification': ['user', 'actor'],
  'user:verification-report': ['actor'],
  'user:close': ['user', 'actor', 'reason'],
  'user:erase': ['user', 'reviewed'],
  'user:erasure-status': ['user'],
  'session:revoke-all-refresh': ['actor'],
  'token:invalidate-all': ['actor'],
  'identity:cache-purge': ['actor'],
  'restore:evidence': [
    'actor',
    'capture',
    'check',
    'apply',
    'out',
    'baseline',
    'restore-point',
    'source',
    'dump',
    'scratch-database',
    'scratch-database-url-file',
    'acknowledge-dump-source',
    'dump-source-reason',
    'admission-policy',
    'waiver',
    'waiver-reason',
  ],
  'email:restore-recover': [
    'actor',
    'apply',
    'discard-missing-key',
    'restore-point',
  ],
  'restore:reapply': ['actor', 'since', 'apply', 'allow-empty'],
  'end-user:erase': ['organization', 'end-user', 'reason', 'actor', 'reviewed'],
  'end-user:erasure-status': ['organization', 'end-user'],
  'end-user:erase-resume': ['organization', 'end-user', 'actor', 'reason'],
  'end-user:erase-abandon': ['organization', 'end-user', 'reason', 'actor'],
  'end-user:erase-sweep': [],
  'email:undeliverable:list': ['status', 'limit', 'cursor'],
  'email:undeliverable:remove': ['id', 'reason'],
  'mfa:reseal': ['deployment', 'batch-size'],
  'mfa:key-status': ['deployment'],
  'email:undeliverable:rekey': ['to-key'],
};
const MUTATING_COMMANDS = new Set(Object.keys(MUTATION_ACTIONS));
const CONTROL_PLANE_COMMANDS = new Set([
  'org:create',
  'key:create',
  'key:revoke',
  'identity:set',
  'identity:release',
  'org:suspend',
  'org:restore',
  'org:grant-entitlement',
  'org:set-terms',
  'org:attach-owner',
  'writing:embed-origin-add',
  'writing:embed-origin-remove',
  'operation:suspend',
  'operation:resume',
  'user:disable',
  'user:restore',
  'user:resend-verification',
  'user:verification-report',
  'user:close',
  'session:revoke-all-refresh',
  'token:invalidate-all',
  'end-user:erase',
  'end-user:erase-resume',
  'end-user:erase-abandon',
]);
const NATIVE_DRY_RUN_COMMANDS = new Set([
  'avatar:sweep',
  'speaking:audio-upload-sweep',
  'writing:chart-upload-sweep',
  'usage:prune',
  'quota:reconcile',
  'user:close',
  'email:undeliverable:remove',
  'mfa:reseal',
  'email:undeliverable:rekey',
]);

/** @param {string | undefined} command @param {ReadonlyMap<string, string>} options @returns {boolean} */
function isMutatingCommand(command, options) {
  return (
    command !== undefined &&
    MUTATING_COMMANDS.has(command) &&
    (command !== 'billing:statement' ||
      options.get('close')?.trim().toLowerCase() === 'true') &&
    // restore:evidence --check only reads; --capture writes the baseline file
    // and --apply writes recovery, so both are mutating (ADR-0275).
    (command !== 'restore:evidence' ||
      options.get('apply')?.trim().toLowerCase() === 'true' ||
      options.get('capture')?.trim().toLowerCase() === 'true') &&
    // email:restore-recover is a dry run unless --apply true is given.
    (command !== 'email:restore-recover' ||
      options.get('apply')?.trim().toLowerCase() === 'true') &&
    (command !== 'restore:reapply' ||
      options.get('apply')?.trim().toLowerCase() === 'true')
  );
}

/** @param {string} databaseName @returns {OperatorDeployment} */
function classifyDatabase(databaseName) {
  return DEPLOYMENT_BY_DATABASE.get(databaseName) ?? 'unknown';
}

/**
 * @param {OperatorDeployment} deployment
 * @param {string | undefined} requestedTarget
 * @param {boolean} [explicitTargetEverywhere] restore:evidence and
 *   email:restore-recover touch both tiers, so they must name their target on
 *   Sandbox too, not only Production.
 */
function requireTargetConfirmation(
  deployment,
  requestedTarget,
  explicitTargetEverywhere = false,
) {
  if (deployment === 'unknown') {
    throw new Error(
      'database deployment cannot be identified; refusing mutation',
    );
  }
  if (
    requestedTarget !== undefined &&
    requestedTarget !== 'production' &&
    requestedTarget !== 'sandbox'
  ) {
    throw new Error('--target must be production or sandbox');
  }
  if (requestedTarget !== undefined && requestedTarget !== deployment) {
    throw new Error(`database target is ${deployment}, not ${requestedTarget}`);
  }
  if (
    explicitTargetEverywhere &&
    requestedTarget === undefined &&
    (deployment === 'production' || deployment === 'sandbox')
  ) {
    throw new Error(`--target ${deployment} is required for this write`);
  }
  if (deployment === 'production' && requestedTarget !== 'production') {
    throw new Error('production writes require --target production');
  }
}

/** @param {OperatorDeployment} deployment @param {string} runtimeScope */
function requireStorageDeployment(deployment, runtimeScope) {
  if (
    (deployment !== 'production' && deployment !== 'sandbox') ||
    runtimeScope !== deployment
  ) {
    throw new Error(
      `object storage scope ${runtimeScope} is incompatible with database deployment ${deployment}`,
    );
  }
}

/** @param {OperatorDeployment} deployment */
function requireControlPlaneDatabase(deployment) {
  if (deployment !== 'production' && deployment !== 'test') {
    throw new Error(
      'control-plane commands require the Production control-plane database',
    );
  }
}

/** @param {Date} processNow @param {Date} databaseNow @returns {MaintenanceClock} */
function effectiveMaintenanceTime(processNow, databaseNow) {
  const processTime = processNow.getTime();
  const databaseTime = databaseNow.getTime();
  if (!Number.isFinite(processTime) || !Number.isFinite(databaseTime)) {
    throw new Error('maintenance clock is invalid');
  }
  return processTime <= databaseTime
    ? { now: processNow, source: 'process' }
    : { now: databaseNow, source: 'database' };
}

/**
 * @param {{host: string; port: number; database: string; deployment: string}} target
 */
function formatOperatorTarget(target) {
  return JSON.stringify({
    event: 'operator_cli_target',
    host: target.host,
    port: target.port,
    database: target.database,
    deployment: target.deployment,
  });
}

/** @param {string} command @param {ReadonlyMap<string, string>} options @returns {OperatorMutationPreview} */
function previewOperatorMutation(command, options) {
  if (!isMutatingCommand(command, options)) {
    throw new Error('command is not a mutating operator command');
  }
  const description = MUTATION_ACTIONS[command];
  if (description === undefined) {
    throw new Error('command is not a mutating operator command');
  }
  const [action, targetOption] = description;
  const target =
    targetOption === undefined ? undefined : options.get(targetOption);
  if (targetOption !== undefined && (target?.trim() ?? '') === '') {
    throw new Error(`operator preview requires --${targetOption}`);
  }
  /** @param {string} name @param {string} value */
  const safeValue = (name, value) => {
    if (name !== 'url' && name !== 'issuer' && name !== 'jwks-url') {
      return value;
    }
    const safeUrl = new URL(value);
    safeUrl.username = '';
    safeUrl.password = '';
    safeUrl.search = '';
    safeUrl.hash = '';
    return safeUrl.href;
  };
  const inputs = Object.fromEntries(
    MUTATION_PREVIEW_OPTIONS[command].flatMap((name) => {
      const value = options.get(name);
      return value === undefined ? [] : [[name, safeValue(name, value)]];
    }),
  );
  if (command === 'identity:set') {
    inputs['key-source'] = options.has('public-keys-file')
      ? 'inline'
      : options.has('jwks-url')
        ? 'url'
        : 'existing';
  }
  if (command === 'billing:adjust' && options.has('reason')) {
    inputs.reason_supplied = 'true';
  }
  if (
    (command === 'operation:suspend' || command === 'operation:resume') &&
    options.has('reason')
  ) {
    inputs.reason_supplied = 'true';
  }
  return {
    command,
    action,
    inputs,
    ...(target === undefined
      ? {}
      : { target: safeValue(targetOption ?? '', target) }),
  };
}

class OperatorCliLockError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'OperatorCliLockError';
  }
}

/** @param {number} pid @returns {boolean} */
function defaultIsProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
}

/**
 * Derives the shared lockfile path for one database target without storing
 * credentials. Returns undefined when no database URL is configured so parallel
 * unit tests that pass empty URLs do not falsely contend before failing usage.
 * @param {string | undefined} command
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | undefined}
 */
function operatorCliLockPath(command, env = process.env) {
  const controlPlaneUrl =
    command !== undefined && CONTROL_PLANE_COMMANDS.has(command)
      ? (env.CONTROL_PLANE_DATABASE_URL?.trim() ?? '')
      : '';
  const rawUrl =
    controlPlaneUrl !== '' ? controlPlaneUrl : (env.DATABASE_URL?.trim() ?? '');
  if (rawUrl === '') {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl);
    const key = `${parsed.hostname.toLowerCase()}:${parsed.port || '5432'}${parsed.pathname}`;
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
    return path.join(tmpdir(), `aihub-operator-cli-${digest}.lock`);
  } catch {
    return path.join(tmpdir(), 'aihub-operator-cli-default.lock');
  }
}

/**
 * @param {string} lockPath
 * @returns {{pid?: unknown; hostname?: unknown} | undefined}
 */
function readLockMetadata(lockPath) {
  try {
    const parsed = /** @type {unknown} */ (
      JSON.parse(readFileSync(lockPath, 'utf8'))
    );
    if (parsed !== null && typeof parsed === 'object') {
      return /** @type {{pid?: unknown; hostname?: unknown}} */ (parsed);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fails fast if another manual or scheduled operator CLI run targeting the same
 * filesystem lock already holds it, before opening any database pool (#560).
 * @param {{
 *   command: string | undefined;
 *   env?: NodeJS.ProcessEnv;
 *   lockPath?: string;
 *   hostname?: string;
 *   pid?: number;
 *   isProcessAlive?: (pid: number) => boolean;
 * }} options
 */
function acquireOperatorCliLock(options) {
  const targetPath =
    options.lockPath ?? operatorCliLockPath(options.command, options.env);
  if (targetPath === undefined) {
    return {
      lockPath: undefined,
      release() {},
    };
  }
  const currentHost = options.hostname ?? osHostname();
  const currentPid = options.pid ?? process.pid;
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    /** @type {number | undefined} */
    let fd;
    try {
      fd = openSync(targetPath, 'wx', 0o600);
      writeFileSync(
        fd,
        JSON.stringify({
          pid: currentPid,
          hostname: currentHost,
          command: options.command ?? 'unknown',
          acquiredAt: new Date().toISOString(),
        }),
        'utf8',
      );
      closeSync(fd);
      fd = undefined;
      let released = false;
      return {
        lockPath: targetPath,
        release() {
          if (released) return;
          released = true;
          const existing = readLockMetadata(targetPath);
          if (
            existing?.pid === currentPid &&
            existing.hostname === currentHost
          ) {
            try {
              unlinkSync(targetPath);
            } catch (error) {
              if (
                !(
                  error !== null &&
                  typeof error === 'object' &&
                  'code' in error &&
                  error.code === 'ENOENT'
                )
              ) {
                throw error;
              }
            }
          }
        },
      };
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Best-effort close on failed metadata write.
        }
        try {
          unlinkSync(targetPath);
        } catch {
          // Best-effort cleanup if we created the file before failing.
        }
      }
      const isExists =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EEXIST';
      if (!isExists) {
        throw error;
      }
      if (attempt === 0) {
        const existing = readLockMetadata(targetPath);
        if (
          existing?.hostname === currentHost &&
          typeof existing.pid === 'number' &&
          Number.isSafeInteger(existing.pid) &&
          existing.pid > 0 &&
          !isAlive(existing.pid)
        ) {
          try {
            unlinkSync(targetPath);
          } catch {
            // Another contender may have already cleared the stale lock.
          }
          continue;
        }
      }
      throw new OperatorCliLockError(
        'another operator CLI command is already running; refusing concurrent run before opening a database pool',
      );
    }
  }
  throw new OperatorCliLockError(
    'another operator CLI command is already running; refusing concurrent run before opening a database pool',
  );
}

module.exports = {
  COMMAND_OPTIONS,
  CONTROL_PLANE_COMMANDS,
  MUTATING_COMMANDS,
  MUTATION_ACTIONS,
  MUTATION_PREVIEW_OPTIONS,
  NATIVE_DRY_RUN_COMMANDS,
  OperatorCliLockError,
  acquireOperatorCliLock,
  classifyDatabase,
  effectiveMaintenanceTime,
  formatOperatorTarget,
  isMutatingCommand,
  operatorCliLockPath,
  previewOperatorMutation,
  requireControlPlaneDatabase,
  requireStorageDeployment,
  requireTargetConfirmation,
};
