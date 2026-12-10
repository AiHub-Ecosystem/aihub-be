import type {
  RuntimeSecretProvider,
  RuntimeSecretSnapshot,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';

import {
  type AvatarStorageOptions,
  S3AvatarStorage,
} from '@/modules/avatar/infrastructure/s3-avatar.storage';

export const KEY =
  'users/usr_01J00000000000000000000000/avatar/ava_01J00000000000000000000001/original';
export const NOW = new Date('2026-10-02T10:00:00.000Z');

export function provider(
  seaweedfs: RuntimeSecretSnapshot['seaweedfs'] | null = {
    accessKeyId: 'access',
    secretAccessKey: 'super-secret-value',
  },
): RuntimeSecretProvider {
  return {
    getSnapshot: (): RuntimeSecretSnapshot => ({
      aiSpeaking: { clientId: 'client', secretKey: 'secret' },
      aiWriting: { token: 'token' },
      resend: { apiKey: 'resend-api-key' },
      userAccessJwt: { privateKeyPem: 'private-key', keyId: 'key-id' },
      emailOutbox: { currentKeyId: 'test', keys: { test: 'k'.repeat(44) } },
      ...(seaweedfs === null || seaweedfs === undefined ? {} : { seaweedfs }),
    }),
  };
}

export function storage(
  options: AvatarStorageOptions = {},
  secrets: RuntimeSecretProvider = provider(),
): S3AvatarStorage {
  const environment = options.environment ?? 'production';
  return new S3AvatarStorage(
    createSeaweedFsS3Client({
      credentials: secrets.getSnapshot().seaweedfs,
    }),
    {
      bucket:
        environment === 'sandbox'
          ? 'aihub-sandbox-user-assets'
          : 'aihub-user-assets',
      now: () => NOW,
      ...options,
    },
  );
}

export function clientAnswering(answer: () => Promise<unknown>) {
  const send = jest.fn((_command: { readonly input: unknown }) => answer());
  return { client: { send } as never, send };
}

export function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}
