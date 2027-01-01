import { isRecord } from '@/common/is-record';
import { readUtf8File } from '@/common/security/secret-document';

import type {
  AiSpeakingRuntimeSecrets,
  AiWritingRuntimeSecrets,
  EmailOutboxRuntimeSecrets,
  RuntimeSecretSnapshot,
  SeaweedFsRuntimeSecrets,
  UserAccessJwtRuntimeSecrets,
  WebSessionRuntimeSecrets,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { readResendSecrets } from './resend-runtime-secrets';

import {
  type RuntimeSecretProviderOptions,
  asRecord,
  assertAllowedKeys,
  configurationError,
  freezeSnapshot,
  requiredRecordString,
  toLegacyContentBackendSecrets,
  webSessionClientSecret,
} from './configured-runtime-secret-shared';

export function loadFromAgentFile(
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
  const aiWritingToken = optionalAiWritingToken(aiWritingRecord['token']);
  const aiWriting: AiWritingRuntimeSecrets =
    aiWritingToken === undefined ? {} : { token: aiWritingToken };
  const resend = readResendSecrets(root['resend'], configurationError);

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

function readLegacyContentBackendKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const label = 'Legacy Content Backend runtime secret bundle';
  const record = asRecord(value, label);
  assertAllowedKeys(record, ['internal_key'], label);
  return requiredRecordString(record, 'internal_key', `${label} internal key`);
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

/**
 * ADR-0289: AIHUB no longer sends this token to AI Writing, so the field may be
 * absent, rendered as null, or empty while it is retired from Vault.
 */
function optionalAiWritingToken(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw configurationError(
      'optional runtime secret is invalid: ai-writing token',
    );
  }
  return value.trim().length === 0 ? undefined : value;
}
