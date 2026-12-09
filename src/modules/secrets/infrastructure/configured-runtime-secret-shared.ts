import {
  asDocument,
  assertOnlyFields,
  requiredDocumentString,
} from '@/common/security/secret-document';
import type {
  AiSpeakingRuntimeSecrets,
  AiWritingRuntimeSecrets,
  EmailOutboxRuntimeSecrets,
  LegacyContentBackendRuntimeSecrets,
  ResendRuntimeSecrets,
  RuntimeSecretSnapshot,
  SeaweedFsRuntimeSecrets,
  UserAccessJwtRuntimeSecrets,
  WebSessionRuntimeSecrets,
} from '@/modules/secrets/application/runtime-secret-provider.port';

export type RuntimeSecretSource = 'env' | 'agent-file';
export type SecretValues = Readonly<Record<string, string | undefined>>;
export type ReadFile = (path: string) => string;

export class RuntimeSecretConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeSecretConfigurationError';
  }
}

/**
 * A base64 or base64url encoding of 32 random bytes is at least 43 characters;
 * anything shorter cannot carry that entropy, and the charset refuses a value
 * a human typed (spaces, quotes, control characters).
 */
const WEB_SESSION_CLIENT_SECRET_MIN_LENGTH = 43;
const WEB_SESSION_CLIENT_SECRET_PATTERN = /^[A-Za-z0-9_+/=-]+$/;
/** The token68 alphabet: a credential that is safe to send as a header value. */
export const HEADER_CREDENTIAL_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;

export function freezeSnapshot(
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

export function hasValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function configurationError(
  message: string,
): RuntimeSecretConfigurationError {
  return new RuntimeSecretConfigurationError(message);
}

export function asRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  return asDocument(value, label, configurationError);
}

export function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: readonly string[],
  label: string,
): void {
  assertOnlyFields(record, allowedKeys, label, configurationError);
}

export function requiredRecordString(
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

/**
 * The BFF secret is guessable at the public edge, so a boot refuses a value
 * that cannot have 32 random bytes behind it: shorter than 43 characters, or
 * built from anything but the base64/base64url alphabet it is generated in.
 * Checked here rather than in the env schema so both sources get one rule.
 */
export function webSessionClientSecret(value: string): string {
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
export function toLegacyContentBackendSecrets(
  internalKey: string | undefined,
): LegacyContentBackendRuntimeSecrets | undefined {
  if (internalKey === undefined) return undefined;
  if (!HEADER_CREDENTIAL_PATTERN.test(internalKey)) {
    throw configurationError('Legacy Content Backend internal key is invalid');
  }
  return { internalKey };
}

export interface RuntimeSecretProviderOptions {
  readonly nodeEnv: string | undefined;
  readonly source: string | undefined;
  readonly secretsFile: string | undefined;
  readonly values: SecretValues;
  readonly writingPracticePreviewTokenFile?: string | undefined;
  readonly readFile?: ReadFile;
}
