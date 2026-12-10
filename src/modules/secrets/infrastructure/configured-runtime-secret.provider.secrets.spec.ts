import {
  agentDocument,
  bffClientSecret,
  emailOutboxEnv,
  legacyInternalKey,
  options,
  resendApiKey,
  speakingClient,
  speakingSecret,
  userAccessKeyId,
  userAccessPrivateKey,
  writingToken,
} from '../../../../test/support/secrets/configured-runtime-secret.provider.spec-support';
import {
  ConfiguredRuntimeSecretProvider,
  RuntimeSecretConfigurationError,
} from './configured-runtime-secret.provider';

describe('ConfiguredRuntimeSecretProvider', () => {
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
