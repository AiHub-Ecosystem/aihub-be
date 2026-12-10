import { type RuntimeSecretProviderOptions } from '@/modules/secrets/infrastructure/configured-runtime-secret.provider';

export const speakingClient = 'speaking-client';
export const speakingSecret = 'speaking-secret';
export const writingToken = 'writing-token';
export const resendApiKey = 'resend-api-key';
export const resendWebhookSecret = 'whsec_test-secret';
export const userAccessPrivateKey = 'user-access-private-key';
export const userAccessKeyId = 'user-access-key-id';
export const emailOutboxCurrentKeyId = '2026-10';
export const emailOutboxKey = Buffer.alloc(32, 7).toString('base64');
export const emailOutboxEnv = {
  EMAIL_OUTBOX_CURRENT_KEY_ID: emailOutboxCurrentKeyId,
  EMAIL_OUTBOX_KEYS: JSON.stringify({
    [emailOutboxCurrentKeyId]: emailOutboxKey,
  }),
};
export const emailOutboxAgent = {
  current_key_id: emailOutboxCurrentKeyId,
  keys: { [emailOutboxCurrentKeyId]: emailOutboxKey },
};
export const emailOutboxSnapshot = {
  currentKeyId: emailOutboxCurrentKeyId,
  keys: { [emailOutboxCurrentKeyId]: emailOutboxKey },
};
// 47 characters of the alphabet the loader accepts: 32 random bytes in base64url
// are 43, and the fixture must stay above the minimum on purpose.
export const bffClientSecret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
export const legacyInternalKey = 'legacy-content-internal-key';

/** An Agent-rendered document that is valid apart from the Web Session bundle. */
export function agentDocument(webSession: Record<string, unknown>): string {
  return JSON.stringify({
    'ai-speaking': {
      client_id: speakingClient,
      secret_key: speakingSecret,
    },
    'ai-writing': { token: writingToken },
    resend: { api_key: resendApiKey },
    'user-access-jwt': {
      private_key_pem: userAccessPrivateKey,
      key_id: userAccessKeyId,
    },
    'email-outbox': emailOutboxAgent,
    ...webSession,
  });
}

export function options(
  overrides: Partial<RuntimeSecretProviderOptions> = {},
): RuntimeSecretProviderOptions {
  return {
    nodeEnv: 'development',
    source: 'env',
    secretsFile: undefined,
    values: {
      DOWNSTREAM_AI_SPEAKING_CLIENT_ID: speakingClient,
      DOWNSTREAM_AI_SPEAKING_SECRET_KEY: speakingSecret,
      DOWNSTREAM_AI_WRITING_TOKEN: writingToken,
      RESEND_API_KEY: resendApiKey,
      AIHUB_USER_ACCESS_JWT_PRIVATE_KEY: userAccessPrivateKey,
      AIHUB_USER_ACCESS_JWT_KID: userAccessKeyId,
      ...emailOutboxEnv,
    },
    ...overrides,
  };
}
