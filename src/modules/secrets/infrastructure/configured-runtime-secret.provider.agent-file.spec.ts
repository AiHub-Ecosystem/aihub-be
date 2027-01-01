import {
  agentDocument,
  bffClientSecret,
  emailOutboxAgent,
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

  // ADR-0289: the legacy Writing token is being retired from Vault.
  function agentFileWithWriting(writing: Record<string, unknown>) {
    const document = JSON.parse(
      agentDocument({ 'web-session': { client_secret: bffClientSecret } }),
    ) as Record<string, unknown>;
    return new ConfiguredRuntimeSecretProvider(
      options({
        source: 'agent-file',
        secretsFile: 'runtime-secrets.json',
        readFile: () => JSON.stringify({ ...document, 'ai-writing': writing }),
      }),
    );
  }

  it.each([
    ['absent', {}],
    ['rendered as null', { token: null }],
    ['empty', { token: '' }],
  ])('starts without the Writing token when it is %s', (_label, writing) => {
    expect(agentFileWithWriting(writing).getSnapshot().aiWriting).toEqual({});
  });

  it('rejects a Writing token that is not a string', () => {
    expect(() => agentFileWithWriting({ token: 42 })).toThrow(
      RuntimeSecretConfigurationError,
    );
  });

  it('starts in env mode without DOWNSTREAM_AI_WRITING_TOKEN', () => {
    const { DOWNSTREAM_AI_WRITING_TOKEN: _omitted, ...values } =
      options().values;
    expect(
      new ConfiguredRuntimeSecretProvider(options({ values })).getSnapshot()
        .aiWriting,
    ).toEqual({});
  });
});
