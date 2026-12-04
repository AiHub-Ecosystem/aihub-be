import {
  ConfiguredRuntimeSecretProvider,
  RuntimeSecretConfigurationError,
  type RuntimeSecretProviderOptions,
} from './configured-runtime-secret.provider';

const speakingClient = 'speaking-client';
const speakingSecret = 'speaking-secret';
const writingToken = 'writing-token';
const resendApiKey = 'resend-api-key';
const resendWebhookSecret = 'whsec_test-secret';
const userAccessPrivateKey = 'user-access-private-key';
const userAccessKeyId = 'user-access-key-id';
const emailOutboxCurrentKeyId = '2026-10';
const emailOutboxKey = Buffer.alloc(32, 7).toString('base64');
const emailOutboxEnv = {
  EMAIL_OUTBOX_CURRENT_KEY_ID: emailOutboxCurrentKeyId,
  EMAIL_OUTBOX_KEYS: JSON.stringify({
    [emailOutboxCurrentKeyId]: emailOutboxKey,
  }),
};
const emailOutboxAgent = {
  current_key_id: emailOutboxCurrentKeyId,
  keys: { [emailOutboxCurrentKeyId]: emailOutboxKey },
};
const emailOutboxSnapshot = {
  currentKeyId: emailOutboxCurrentKeyId,
  keys: { [emailOutboxCurrentKeyId]: emailOutboxKey },
};
// 47 characters of the alphabet the loader accepts: 32 random bytes in base64url
// are 43, and the fixture must stay above the minimum on purpose.
const bffClientSecret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const legacyInternalKey = 'legacy-content-internal-key';

/** An Agent-rendered document that is valid apart from the Web Session bundle. */
function agentDocument(webSession: Record<string, unknown>): string {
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

function options(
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

describe('ConfiguredRuntimeSecretProvider', () => {
  it('loads typed runtime secrets from the explicit local source', () => {
    const provider = new ConfiguredRuntimeSecretProvider(options());

    expect(provider.getSnapshot()).toEqual({
      aiSpeaking: {
        clientId: speakingClient,
        secretKey: speakingSecret,
      },
      aiWriting: { token: writingToken },
      resend: { apiKey: resendApiKey },
      userAccessJwt: {
        privateKeyPem: userAccessPrivateKey,
        keyId: userAccessKeyId,
      },
      emailOutbox: emailOutboxSnapshot,
    });
  });

  it('loads the optional Resend webhook secret from either source', () => {
    expect(
      new ConfiguredRuntimeSecretProvider(
        options({
          values: {
            ...options().values,
            RESEND_WEBHOOK_SECRET: resendWebhookSecret,
          },
        }),
      ).getSnapshot().resend,
    ).toEqual({ apiKey: resendApiKey, webhookSecret: resendWebhookSecret });

    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        source: 'agent-file',
        secretsFile: 'runtime-secrets.json',
        readFile: () =>
          agentDocument({
            'web-session': { client_secret: bffClientSecret },
            resend: {
              api_key: resendApiKey,
              webhook_secret: resendWebhookSecret,
            },
          }),
      }),
    );
    expect(provider.getSnapshot().resend).toEqual({
      apiKey: resendApiKey,
      webhookSecret: resendWebhookSecret,
    });
  });

  it('loads the Writing preview credential from its separate file', () => {
    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        writingPracticePreviewTokenFile: 'preview-token',
        readFile: () => 'writing-dev-token\n',
      }),
    );

    expect(provider.getSnapshot()).toMatchObject({
      aiWriting: { token: writingToken },
      writingPracticePreviewToken: 'writing-dev-token',
    });
  });

  it.each(['', writingToken])(
    'rejects an empty or reused Writing preview credential (%#)',
    (fileContents) => {
      expect(
        () =>
          new ConfiguredRuntimeSecretProvider(
            options({
              writingPracticePreviewTokenFile: 'preview-token',
              readFile: () => fileContents,
            }),
          ),
      ).toThrow('Writing practice preview credential is invalid');
    },
  );

  it('loads an Agent-rendered JSON snapshot and keeps it stable after startup', () => {
    let fileContents = JSON.stringify({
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
      'web-session': { client_secret: bffClientSecret },
      seaweedfs: {
        access_key_id: 'storage-access',
        secret_access_key: 'storage-secret',
      },
    });
    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        source: 'agent-file',
        secretsFile: 'runtime-secrets.json',
        readFile: () => fileContents,
      }),
    );
    const first = provider.getSnapshot();
    fileContents = '{"ai-writing":{"token":"changed"}}';

    expect(first).toEqual({
      aiSpeaking: {
        clientId: speakingClient,
        secretKey: speakingSecret,
      },
      aiWriting: { token: writingToken },
      resend: { apiKey: resendApiKey },
      userAccessJwt: {
        privateKeyPem: userAccessPrivateKey,
        keyId: userAccessKeyId,
      },
      emailOutbox: emailOutboxSnapshot,
      webSession: { clientSecret: bffClientSecret },
      seaweedfs: {
        accessKeyId: 'storage-access',
        secretAccessKey: 'storage-secret',
      },
    });
    expect(provider.getSnapshot()).toBe(first);
  });

  it('keeps serving the loaded snapshot once the Agent-rendered file becomes unreadable', () => {
    let available = true;
    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        source: 'agent-file',
        secretsFile: 'runtime-secrets.json',
        readFile: () => {
          if (!available) throw new Error('Vault Agent is gone');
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
            'web-session': { client_secret: bffClientSecret },
          });
        },
      }),
    );
    const loaded = provider.getSnapshot();

    // Vault or its Agent going away after startup changes nothing in-process.
    available = false;

    expect(provider.getSnapshot()).toBe(loaded);
    expect(provider.getSnapshot().aiWriting).toEqual({ token: writingToken });
  });

  it('fails closed when the email-outbox key bundle is missing', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            values: {
              DOWNSTREAM_AI_SPEAKING_CLIENT_ID: speakingClient,
              DOWNSTREAM_AI_SPEAKING_SECRET_KEY: speakingSecret,
              DOWNSTREAM_AI_WRITING_TOKEN: writingToken,
              RESEND_API_KEY: resendApiKey,
              AIHUB_USER_ACCESS_JWT_PRIVATE_KEY: userAccessPrivateKey,
              AIHUB_USER_ACCESS_JWT_KID: userAccessKeyId,
            },
          }),
        ),
    ).toThrow('required runtime secret is missing');

    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () =>
              JSON.stringify({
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
              }),
          }),
        ),
    ).toThrow(RuntimeSecretConfigurationError);
  });

  it('requires an explicit env source and rejects it for production', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({ nodeEnv: 'test', source: undefined }),
        ),
    ).toThrow(
      'AIHUB_RUNTIME_SECRET_SOURCE or AIHUB_RUNTIME_SECRETS_FILE is required',
    );

    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({ nodeEnv: 'production', source: 'env' }),
        ),
    ).toThrow(
      'environment source is allowed only for local development and tests',
    );
  });

  it('rejects an environment source outside local development and tests', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            nodeEnv: 'staging',
            source: 'env',
          }),
        ),
    ).toThrow(
      'environment source is allowed only for local development and tests',
    );
  });

  it('rejects unexpected Agent-file root and bundle fields', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () =>
              JSON.stringify({
                'ai-speaking': {
                  client_id: speakingClient,
                  secret_key: speakingSecret,
                  leaked: 'unexpected',
                },
                'ai-writing': { token: writingToken },
                resend: { api_key: resendApiKey },
                'user-access-jwt': {
                  private_key_pem: userAccessPrivateKey,
                  key_id: userAccessKeyId,
                },
                'email-outbox': emailOutboxAgent,
              }),
          }),
        ),
    ).toThrow('contains unexpected fields');

    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () =>
              JSON.stringify({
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
                extra: { value: 'unexpected' },
              }),
          }),
        ),
    ).toThrow('contains unexpected fields');
  });

  it('rejects a missing required credential without exposing its value', () => {
    const marker = 'super-private-speaking-secret';

    const construct = (): ConfiguredRuntimeSecretProvider =>
      new ConfiguredRuntimeSecretProvider(
        options({
          values: {
            DOWNSTREAM_AI_SPEAKING_CLIENT_ID: speakingClient,
            DOWNSTREAM_AI_SPEAKING_SECRET_KEY: marker,
          },
        }),
      );

    expect(construct).toThrow(RuntimeSecretConfigurationError);
    // The marker is the secret itself; it must not reach the error text.
    expect(construct).not.toThrow(marker);
  });

  it('does not invent placeholder credentials in test mode', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            nodeEnv: 'test',
            values: {},
          }),
        ),
    ).toThrow('required runtime secret is missing');
  });

  it('rejects malformed Agent-rendered data without exposing raw JSON', () => {
    const marker = 'private-json-secret';

    const construct = (): ConfiguredRuntimeSecretProvider =>
      new ConfiguredRuntimeSecretProvider(
        options({
          source: 'agent-file',
          secretsFile: 'runtime-secrets.json',
          readFile: () => `{"ai-speaking":{"secret_key":"${marker}"}`,
        }),
      );

    expect(construct).toThrow(RuntimeSecretConfigurationError);
    // The marker is the raw JSON payload; it must not reach the error text.
    expect(construct).not.toThrow(marker);
  });

  it('fails closed when the Agent-rendered file is unavailable', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () => {
              throw new Error('private file-system detail');
            },
          }),
        ),
    ).toThrow('runtime secret file cannot be read');
  });

  it('carries the BFF client secret from the local variable when one is set', () => {
    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        values: {
          ...options().values,
          AIHUB_WEB_SESSION_CLIENT_SECRET: bffClientSecret,
        },
      }),
    );

    expect(provider.getSnapshot().webSession).toEqual({
      clientSecret: bffClientSecret,
    });
  });

  /**
   * The one bundle a local environment may leave out, because the Web Session
   * routes answer 503 for it rather than failing the boot of a machine that has
   * no Customer Web BFF. A production instance reads the Agent file, where it
   * is required, so it cannot reach that state.
   */
  it('omits the BFF client secret locally rather than inventing one', () => {
    const provider = new ConfiguredRuntimeSecretProvider(options());

    expect(provider.getSnapshot().webSession).toBeUndefined();
  });

  it('refuses to boot an Agent-rendered document with no BFF client secret', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () => agentDocument({}),
          }),
        ),
    ).toThrow('Web Session runtime secret bundle has an invalid shape');
  });

  it.each([
    ['shorter than 32 bytes', 'too-short-bff-client-secret'],
    ['outside the base64 alphabet', `${bffClientSecret.slice(0, 40)} secret`],
  ])('refuses a local BFF client secret %s', (_case, weakSecret) => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            values: {
              ...options().values,
              AIHUB_WEB_SESSION_CLIENT_SECRET: weakSecret,
            },
          }),
        ),
    ).toThrow(RuntimeSecretConfigurationError);
  });

  it('refuses an Agent-rendered BFF client secret that cannot carry 32 random bytes', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            source: 'agent-file',
            secretsFile: 'runtime-secrets.json',
            readFile: () =>
              agentDocument({ 'web-session': { client_secret: 'short' } }),
          }),
        ),
    ).toThrow(RuntimeSecretConfigurationError);
  });

  it('carries the Legacy Content Backend internal key from the local variable', () => {
    const provider = new ConfiguredRuntimeSecretProvider(
      options({
        values: {
          ...options().values,
          AIHUB_LEGACY_BACKEND_INTERNAL_KEY: legacyInternalKey,
        },
      }),
    );

    expect(provider.getSnapshot().legacyContentBackend).toEqual({
      internalKey: legacyInternalKey,
    });
  });

  it.each([
    [
      'carries',
      { internal_key: legacyInternalKey },
      { internalKey: legacyInternalKey },
    ],
    ['omits', undefined, undefined],
  ])(
    '%s the Legacy Content Backend key an Agent-rendered document may hold',
    (_case, bundle, expected) => {
      const provider = new ConfiguredRuntimeSecretProvider(
        options({
          source: 'agent-file',
          secretsFile: 'runtime-secrets.json',
          readFile: () =>
            agentDocument({
              'web-session': { client_secret: bffClientSecret },
              ...(bundle === undefined
                ? {}
                : { 'legacy-content-backend': bundle }),
            }),
        }),
      );

      expect(provider.getSnapshot().legacyContentBackend).toEqual(expected);
    },
  );

  it.each(['env', 'agent-file'] as const)(
    'refuses a %s Legacy Content Backend key that cannot be a header value, without exposing it',
    (source) => {
      const malformedKey = 'legacy key\r\nX-Injected: 1';
      const construct = (): ConfiguredRuntimeSecretProvider =>
        new ConfiguredRuntimeSecretProvider(
          source === 'env'
            ? options({
                values: {
                  ...options().values,
                  AIHUB_LEGACY_BACKEND_INTERNAL_KEY: malformedKey,
                },
              })
            : options({
                source: 'agent-file',
                secretsFile: 'runtime-secrets.json',
                readFile: () =>
                  agentDocument({
                    'web-session': { client_secret: bffClientSecret },
                    'legacy-content-backend': { internal_key: malformedKey },
                  }),
              }),
        );

      expect(construct).toThrow(RuntimeSecretConfigurationError);
      expect(construct).not.toThrow(/legacy key/);
    },
  );

  it('rejects a partial optional SeaweedFS bundle', () => {
    expect(
      () =>
        new ConfiguredRuntimeSecretProvider(
          options({
            values: {
              DOWNSTREAM_AI_SPEAKING_CLIENT_ID: speakingClient,
              DOWNSTREAM_AI_SPEAKING_SECRET_KEY: speakingSecret,
              DOWNSTREAM_AI_WRITING_TOKEN: writingToken,
              RESEND_API_KEY: resendApiKey,
              AIHUB_USER_ACCESS_JWT_PRIVATE_KEY: userAccessPrivateKey,
              AIHUB_USER_ACCESS_JWT_KID: userAccessKeyId,
              SEAWEEDFS_ACCESS_KEY_ID: 'storage-access',
              ...emailOutboxEnv,
            },
          }),
        ),
    ).toThrow('SeaweedFS runtime secret bundle is incomplete');
  });
});
