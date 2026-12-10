import {
  agentDocument,
  bffClientSecret,
  emailOutboxAgent,
  emailOutboxSnapshot,
  options,
  resendApiKey,
  resendWebhookSecret,
  speakingClient,
  speakingSecret,
  userAccessKeyId,
  userAccessPrivateKey,
  writingToken,
} from '../../../../test/support/secrets/configured-runtime-secret.provider.spec-support';
import { ConfiguredRuntimeSecretProvider } from './configured-runtime-secret.provider';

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
});
