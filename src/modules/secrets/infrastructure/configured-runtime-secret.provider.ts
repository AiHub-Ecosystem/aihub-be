import { isRecord } from '@/common/is-record';
import {
  asDocument,
  assertOnlyFields,
  readUtf8File,
  requiredDocumentString,
} from '@/common/security/secret-document';

import type {
  AiSpeakingRuntimeSecrets,
  AiWritingRuntimeSecrets,
  EmailOutboxRuntimeSecrets,
  LegacyContentBackendRuntimeSecrets,
  ResendRuntimeSecrets,
  RuntimeSecretProvider,
  RuntimeSecretSnapshot,
  SeaweedFsRuntimeSecrets,
  UserAccessJwtRuntimeSecrets,
  WebSessionRuntimeSecrets,
} from '@/modules/secrets/application/runtime-secret-provider.port';

type RuntimeSecretSource = 'env' | 'agent-file';
type SecretValues = Readonly<Record<string, string | undefined>>;
type ReadFile = (path: string) => string;

/**
 * A base64 or base64url encoding of 32 random bytes is at least 43 characters;
 * anything shorter cannot carry that entropy, and the charset refuses a value
 * a human typed (spaces, quotes, control characters).
 */
const WEB_SESSION_CLIENT_SECRET_MIN_LENGTH = 43;
const WEB_SESSION_CLIENT_SECRET_PATTERN = /^[A-Za-z0-9_+/=-]+$/;
/** The token68 alphabet: a credential that is safe to send as a header value. */
const HEADER_CREDENTIAL_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;

export interface RuntimeSecretProviderOptions {
  readonly nodeEnv: string | undefined;
  readonly source: string | undefined;
  readonly secretsFile: string | undefined;
  readonly values: SecretValues;
  readonly writingPracticePreviewTokenFile?: string | undefined;
  readonly readFile?: ReadFile;
}

export class RuntimeSecretConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeSecretConfigurationError';
  }
}

export function createRuntimeSecretProvider(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretProvider {
  return new ConfiguredRuntimeSecretProvider(options);
}

export class ConfiguredRuntimeSecretProvider implements RuntimeSecretProvider {
  private readonly snapshot: RuntimeSecretSnapshot;

  constructor(options: RuntimeSecretProviderOptions) {
    const source = resolveSource(options);
    const snapshot =
      source === 'env'
        ? loadFromEnvironment(options)
        : loadFromAgentFile(options);
    const path = options.writingPracticePreviewTokenFile;
    this.snapshot =
      path === undefined
        ? snapshot
        : Object.freeze({
            ...snapshot,
            writingPracticePreviewToken: readWritingPracticePreviewToken(
              path,
              options.readFile ?? readUtf8File,
              snapshot.aiWriting.token,
            ),
          });
  }

  getSnapshot(): RuntimeSecretSnapshot {
    return this.snapshot;
  }
}

function readWritingPracticePreviewToken(
  path: string,
  read: ReadFile,
  standardToken: string,
): string {
  let token: string;
  try {
    token = read(path).trim();
  } catch {
    throw configurationError(
      'Writing practice preview credential file is unreadable',
    );
  }
  if (
    token === standardToken.trim() ||
    !HEADER_CREDENTIAL_PATTERN.test(token)
  ) {
    throw configurationError('Writing practice preview credential is invalid');
  }
  return token;
}

function resolveSource(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretSource {
  const explicitSource = options.source?.trim();
  if (explicitSource === 'env' || explicitSource === 'agent-file') {
    if (
      explicitSource === 'env' &&
      options.nodeEnv !== 'development' &&
      options.nodeEnv !== 'test'
    ) {
      throw configurationError(
        'environment source is allowed only for local development and tests',
      );
    }
    return explicitSource;
  }

  if (explicitSource !== undefined && explicitSource.length > 0) {
    throw configurationError('AIHUB_RUNTIME_SECRET_SOURCE is invalid');
  }

  if (hasValue(options.secretsFile)) {
    return 'agent-file';
  }

  throw configurationError(
    'AIHUB_RUNTIME_SECRET_SOURCE or AIHUB_RUNTIME_SECRETS_FILE is required',
  );
}

function loadFromEnvironment(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretSnapshot {
  const getRequired = (name: string, label: string): string => {
    const value = options.values[name];
    if (hasValue(value)) {
      return value;
    }
    throw configurationError(`required runtime secret is missing: ${label}`);
  };

  const aiSpeaking: AiSpeakingRuntimeSecrets = {
    clientId: getRequired(
      'DOWNSTREAM_AI_SPEAKING_CLIENT_ID',
      'ai-speaking client id',
    ),
    secretKey: getRequired(
      'DOWNSTREAM_AI_SPEAKING_SECRET_KEY',
      'ai-speaking secret key',
    ),
  };
  const aiWriting: AiWritingRuntimeSecrets = {
    token: getRequired('DOWNSTREAM_AI_WRITING_TOKEN', 'ai-writing token'),
  };
  const resend: ResendRuntimeSecrets = {
    apiKey: getRequired('RESEND_API_KEY', 'Resend API key'),
  };
  const userAccessJwt: UserAccessJwtRuntimeSecrets = {
    privateKeyPem: getRequired(
      'AIHUB_USER_ACCESS_JWT_PRIVATE_KEY',
      'User Access JWT private key',
    ),
    keyId: getRequired('AIHUB_USER_ACCESS_JWT_KID', 'User Access JWT key id'),
  };

  const seaweedfs = loadOptionalSeaweedFs(options.values);
  const emailOutbox = loadEmailOutboxFromEnvironment(options.values);
  const legacyKey = options.values['AIHUB_LEGACY_BACKEND_INTERNAL_KEY'];
  return freezeSnapshot(
    aiSpeaking,
    aiWriting,
    resend,
    userAccessJwt,
    seaweedfs,
    emailOutbox,
    loadOptionalWebSession(options.values),
    toLegacyContentBackendSecrets(hasValue(legacyKey) ? legacyKey : undefined),
  );
}

function loadFromAgentFile(
  options: RuntimeSecretProviderOptions,
): RuntimeSecretSnapshot {
  const path = options.secretsFile?.trim();
  if (path === undefined || path.length === 0) {
    throw configurationError('AIHUB_RUNTIME_SECRETS_FILE is required');
  }

  let raw: string;
  try {
    raw = (options.readFile ?? readUtf8File)(path);
  } catch {
    throw configurationError('runtime secret file cannot be read');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configurationError('runtime secret file is not valid JSON');
  }

  const root = asRecord(parsed, 'runtime secret document');
  assertAllowedKeys(
    root,
    [
      'ai-speaking',
      'ai-writing',
      'resend',
      'user-access-jwt',
      'seaweedfs',
      'email-outbox',
      'web-session',
      'legacy-content-backend',
    ],
    'runtime secret document',
  );
  const aiSpeakingRecord = asRecord(
    root['ai-speaking'],
    'ai-speaking runtime secret bundle',
  );
  assertAllowedKeys(
    aiSpeakingRecord,
    ['client_id', 'secret_key'],
    'ai-speaking runtime secret bundle',
  );
  const aiWritingRecord = asRecord(
    root['ai-writing'],
    'ai-writing runtime secret bundle',
  );
  assertAllowedKeys(
    aiWritingRecord,
    ['token'],
    'ai-writing runtime secret bundle',
  );
  const aiSpeaking: AiSpeakingRuntimeSecrets = {
    clientId: requiredRecordString(
      aiSpeakingRecord,
      'client_id',
      'ai-speaking client id',
    ),
    secretKey: requiredRecordString(
      aiSpeakingRecord,
      'secret_key',
      'ai-speaking secret key',
    ),
  };
  const aiWriting: AiWritingRuntimeSecrets = {
    token: requiredRecordString(aiWritingRecord, 'token', 'ai-writing token'),
  };
  const resendRecord = asRecord(root['resend'], 'Resend runtime secret bundle');
  assertAllowedKeys(resendRecord, ['api_key'], 'Resend runtime secret bundle');
  const resend: ResendRuntimeSecrets = {
    apiKey: requiredRecordString(resendRecord, 'api_key', 'Resend API key'),
  };

  const userAccessJwtRecord = asRecord(
    root['user-access-jwt'],
    'User Access JWT runtime secret bundle',
  );
  assertAllowedKeys(
    userAccessJwtRecord,
    ['private_key_pem', 'key_id'],
    'User Access JWT runtime secret bundle',
  );
  const userAccessJwt: UserAccessJwtRuntimeSecrets = {
    privateKeyPem: requiredRecordString(
      userAccessJwtRecord,
      'private_key_pem',
      'User Access JWT private key',
    ),
    keyId: requiredRecordString(
      userAccessJwtRecord,
      'key_id',
      'User Access JWT key id',
    ),
  };

  const seaweedfsValue = root['seaweedfs'];
  const seaweedfs =
    seaweedfsValue === undefined
      ? undefined
      : loadSeaweedFsRecord(
          asRecord(seaweedfsValue, 'SeaweedFS runtime secret bundle'),
        );
  if (seaweedfs !== undefined) {
    assertAllowedKeys(
      asRecord(seaweedfsValue, 'SeaweedFS runtime secret bundle'),
      ['access_key_id', 'secret_access_key'],
      'SeaweedFS runtime secret bundle',
    );
  }
  const emailOutboxRecord = asRecord(
    root['email-outbox'],
    'email-outbox runtime secret bundle',
  );
  assertAllowedKeys(
    emailOutboxRecord,
    ['current_key_id', 'keys'],
    'email-outbox runtime secret bundle',
  );
  const emailOutbox = loadEmailOutboxRecord(emailOutboxRecord);
  // Required, not optional: a production or staging instance that renders no
  // Web Session bundle must refuse to boot rather than serve the Web Session
  // routes as open ones.
  const webSessionRecord = asRecord(
    root['web-session'],
    'Web Session runtime secret bundle',
  );
  assertAllowedKeys(
    webSessionRecord,
    ['client_secret'],
    'Web Session runtime secret bundle',
  );
  const webSession: WebSessionRuntimeSecrets = {
    clientSecret: webSessionClientSecret(
      requiredRecordString(
        webSessionRecord,
        'client_secret',
        'Customer Web BFF client secret',
      ),
    ),
  };
  return freezeSnapshot(
    aiSpeaking,
    aiWriting,
    resend,
    userAccessJwt,
    seaweedfs,
    emailOutbox,
    webSession,
    toLegacyContentBackendSecrets(
      readLegacyContentBackendKey(root['legacy-content-backend']),
    ),
  );
}

function loadEmailOutboxFromEnvironment(
  values: SecretValues,
): EmailOutboxRuntimeSecrets {
  const currentKeyId = values['EMAIL_OUTBOX_CURRENT_KEY_ID'];
  const keysJson = values['EMAIL_OUTBOX_KEYS'];
  if (!hasValue(currentKeyId) || !hasValue(keysJson)) {
    throw configurationError(
      'required runtime secret is missing: email-outbox key bundle',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(keysJson);
  } catch {
    throw configurationError('email-outbox keys are not valid JSON');
  }
  if (!isRecord(parsed)) {
    throw configurationError('email-outbox keys have an invalid shape');
  }
  const keys: Record<string, string> = {};
  for (const [keyId, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw configurationError('email-outbox keys have an invalid shape');
    }
    keys[keyId] = value;
  }
  const bundle: EmailOutboxRuntimeSecrets = { currentKeyId, keys };
  if (!Object.prototype.hasOwnProperty.call(keys, currentKeyId)) {
    throw configurationError('email-outbox current key id is not provisioned');
  }
  return bundle;
}

function loadEmailOutboxRecord(
  record: Record<string, unknown>,
): EmailOutboxRuntimeSecrets {
  const currentKeyId = requiredRecordString(
    record,
    'current_key_id',
    'email-outbox current key id',
  );
  const keysValue = record['keys'];
  if (!isRecord(keysValue)) {
    throw configurationError('email-outbox keys have an invalid shape');
  }
  const keys: Record<string, string> = {};
  for (const [keyId, value] of Object.entries(keysValue)) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw configurationError('email-outbox keys have an invalid shape');
    }
    keys[keyId] = value;
  }
  if (Object.keys(keys).length === 0 || !(currentKeyId in keys)) {
    throw configurationError('email-outbox current key id is not provisioned');
  }
  return { currentKeyId, keys };
}

/**
 * The one runtime secret a local environment may leave out. Every other
 * credential is required in both sources, because AIHUB cannot serve a request
 * without one; the Customer Web BFF client secret gates routes a deployment
 * that has no Customer Web may never call, so its absence is a state the
 * routes report rather than a boot failure.
 */
function loadOptionalWebSession(
  values: SecretValues,
): WebSessionRuntimeSecrets | undefined {
  const clientSecret = values['AIHUB_WEB_SESSION_CLIENT_SECRET'];
  if (!hasValue(clientSecret)) return undefined;
  return { clientSecret: webSessionClientSecret(clientSecret) };
}

/**
 * The BFF secret is guessable at the public edge, so a boot refuses a value
 * that cannot have 32 random bytes behind it: shorter than 43 characters, or
 * built from anything but the base64/base64url alphabet it is generated in.
 * Checked here rather than in the env schema so both sources get one rule.
 */
function webSessionClientSecret(value: string): string {
  if (value.length < WEB_SESSION_CLIENT_SECRET_MIN_LENGTH) {
    throw configurationError(
      'Customer Web BFF client secret is shorter than 32 bytes',
    );
  }
  if (!WEB_SESSION_CLIENT_SECRET_PATTERN.test(value)) {
    throw configurationError(
      'Customer Web BFF client secret has characters outside the base64 alphabet',
    );
  }
  return value;
}

/** Optional in both sources (#2250); a key that is present must be header-safe. */
function toLegacyContentBackendSecrets(
  internalKey: string | undefined,
): LegacyContentBackendRuntimeSecrets | undefined {
  if (internalKey === undefined) return undefined;
  if (!HEADER_CREDENTIAL_PATTERN.test(internalKey)) {
    throw configurationError('Legacy Content Backend internal key is invalid');
  }
  return { internalKey };
}

function readLegacyContentBackendKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const label = 'Legacy Content Backend runtime secret bundle';
  const record = asRecord(value, label);
  assertAllowedKeys(record, ['internal_key'], label);
  return requiredRecordString(record, 'internal_key', `${label} internal key`);
}

function loadOptionalSeaweedFs(
  values: SecretValues,
): SeaweedFsRuntimeSecrets | undefined {
  const accessKeyId = values['SEAWEEDFS_ACCESS_KEY_ID'];
  const secretAccessKey = values['SEAWEEDFS_SECRET_ACCESS_KEY'];
  if (!hasValue(accessKeyId) && !hasValue(secretAccessKey)) {
    return undefined;
  }
  if (!hasValue(accessKeyId) || !hasValue(secretAccessKey)) {
    throw configurationError('SeaweedFS runtime secret bundle is incomplete');
  }
  return { accessKeyId, secretAccessKey };
}

function loadSeaweedFsRecord(
  record: Record<string, unknown>,
): SeaweedFsRuntimeSecrets {
  return {
    accessKeyId: requiredRecordString(
      record,
      'access_key_id',
      'SeaweedFS access key id',
    ),
    secretAccessKey: requiredRecordString(
      record,
      'secret_access_key',
      'SeaweedFS secret access key',
    ),
  };
}

function freezeSnapshot(
  aiSpeaking: AiSpeakingRuntimeSecrets,
  aiWriting: AiWritingRuntimeSecrets,
  resend: ResendRuntimeSecrets,
  userAccessJwt: UserAccessJwtRuntimeSecrets,
  seaweedfs: SeaweedFsRuntimeSecrets | undefined,
  emailOutbox: EmailOutboxRuntimeSecrets,
  webSession: WebSessionRuntimeSecrets | undefined,
  legacyContentBackend: LegacyContentBackendRuntimeSecrets | undefined,
): RuntimeSecretSnapshot {
  const snapshot = {
    aiSpeaking: Object.freeze(aiSpeaking),
    aiWriting: Object.freeze(aiWriting),
    resend: Object.freeze(resend),
    userAccessJwt: Object.freeze(userAccessJwt),
    ...(seaweedfs === undefined ? {} : { seaweedfs: Object.freeze(seaweedfs) }),
    emailOutbox: Object.freeze({
      currentKeyId: emailOutbox.currentKeyId,
      keys: Object.freeze({ ...emailOutbox.keys }),
    }),
    ...(webSession === undefined
      ? {}
      : { webSession: Object.freeze(webSession) }),
    ...(legacyContentBackend === undefined
      ? {}
      : { legacyContentBackend: Object.freeze(legacyContentBackend) }),
  };
  return Object.freeze(snapshot);
}

function hasValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function configurationError(message: string): RuntimeSecretConfigurationError {
  return new RuntimeSecretConfigurationError(message);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  return asDocument(value, label, configurationError);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: readonly string[],
  label: string,
): void {
  assertOnlyFields(record, allowedKeys, label, configurationError);
}

function requiredRecordString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  return requiredDocumentString(
    record,
    key,
    `required runtime secret is missing: ${label}`,
    configurationError,
  );
}
