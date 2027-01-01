import { isRecord } from '@/common/is-record';

import type {
  AiSpeakingRuntimeSecrets,
  AiWritingRuntimeSecrets,
  EmailOutboxRuntimeSecrets,
  ResendRuntimeSecrets,
  RuntimeSecretSnapshot,
  SeaweedFsRuntimeSecrets,
  UserAccessJwtRuntimeSecrets,
  WebSessionRuntimeSecrets,
} from '@/modules/secrets/application/runtime-secret-provider.port';

import {
  type RuntimeSecretProviderOptions,
  type SecretValues,
  configurationError,
  freezeSnapshot,
  hasValue,
  toLegacyContentBackendSecrets,
  webSessionClientSecret,
} from './configured-runtime-secret-shared';

export function loadFromEnvironment(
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
  const aiWritingToken = options.values['DOWNSTREAM_AI_WRITING_TOKEN'];
  const aiWriting: AiWritingRuntimeSecrets = hasValue(aiWritingToken)
    ? { token: aiWritingToken }
    : {};
  const resend: ResendRuntimeSecrets = {
    apiKey: getRequired('RESEND_API_KEY', 'Resend API key'),
    ...(hasValue(options.values['RESEND_WEBHOOK_SECRET'])
      ? { webhookSecret: options.values['RESEND_WEBHOOK_SECRET'] }
      : {}),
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
