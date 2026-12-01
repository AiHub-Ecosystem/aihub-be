import type { ListedAvatarObject } from '@/modules/avatar/application/avatar-storage.port';
import type {
  RuntimeSecretProvider,
  RuntimeSecretSnapshot,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';

import {
  type AvatarStorageOptions,
  S3AvatarStorage,
} from './s3-avatar.storage';

const KEY =
  'users/usr_01J00000000000000000000000/avatar/ava_01J00000000000000000000001/original';
const NOW = new Date('2026-10-02T10:00:00.000Z');

function provider(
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

function storage(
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

function clientAnswering(answer: () => Promise<unknown>) {
  const send = jest.fn((_command: { readonly input: unknown }) => answer());
  return { client: { send } as never, send };
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

describe('S3AvatarStorage', () => {
  describe('upload URL', () => {
    it('signs upload metadata without browser-managed length or SDK checksums', async () => {
      const { url, expiresAt } = await storage().createUploadUrl({
        objectKey: KEY,
        contentType: 'image/png',
      });

      const parsed = new URL(url);
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe('s3.wispace.app');
      expect(parsed.pathname).toBe(`/aihub-user-asset-staging/${KEY}`);
      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(
        parsed.searchParams.get('X-Amz-SignedHeaders')?.split(';'),
      ).toEqual(
        expect.arrayContaining(['cache-control', 'content-type', 'host']),
      );
      expect(
        parsed.searchParams.get('X-Amz-SignedHeaders')?.split(';'),
      ).not.toContain('content-length');
      expect(parsed.searchParams.has('x-amz-checksum-crc32')).toBe(false);
      expect(parsed.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(
        false,
      );
      expect(expiresAt).toEqual(new Date('2026-10-02T10:05:00.000Z'));
    });

    it('never puts the secret key in the URL', async () => {
      const { url } = await storage().createUploadUrl({
        objectKey: KEY,
        contentType: 'image/png',
      });

      expect(url).not.toContain('super-secret-value');
    });

    it.each([
      '../users/x',
      'orgs/org_x/speaking/a/original',
      'users/a b/avatar',
      'users/x?y',
    ])('refuses the key %s before signing', async (objectKey) => {
      await expect(
        storage().createUploadUrl({
          objectKey,
          contentType: 'image/png',
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    });

    it.each([`users/${'a'.repeat(1_025)}`, 'users/x#y', 'users/x\ty'])(
      'refuses the shared-rule key %s before signing',
      async (objectKey) => {
        await expect(
          storage().createUploadUrl({
            objectKey,
            contentType: 'image/png',
          }),
        ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      },
    );
  });

  describe('public URL', () => {
    it('is the approved origin, then the bucket, then the key', () => {
      expect(storage().publicUrl(KEY)).toBe(
        `https://s3.wispace.app/aihub-user-assets/${KEY}`,
      );
    });

    it('carries no signature or credential', () => {
      expect(storage().publicUrl(KEY)).not.toMatch(
        /X-Amz|Signature|access|super-secret-value/,
      );
    });

    it.each(['../users/x', 'orgs/org_x/speaking/a/original', 'users/x?y'])(
      'refuses the key %s',
      (objectKey) => {
        expect(thrown(() => storage().publicUrl(objectKey))).toMatchObject({
          code: 'INTERNAL_ERROR',
        });
      },
    );
  });

  describe('configuration', () => {
    it.each([
      ['production', 'aihub-sandbox-user-assets'],
      ['sandbox', 'aihub-user-assets'],
    ] as const)(
      'answers storage unavailable when the %s scope is mapped to %s',
      async (environment, bucket) => {
        const { client, send } = clientAnswering(async () => ({}));
        const misconfigured = storage({ environment, bucket, client });

        await expect(
          misconfigured.createUploadUrl({
            objectKey: KEY,
            contentType: 'image/png',
          }),
        ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
        await expect(
          (async () => {
            for await (const _ of misconfigured.listObjects('users/')) {
              // never reached
            }
          })(),
        ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
        expect(send).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['production', 'aihub-user-assets'],
      ['sandbox', 'aihub-sandbox-user-assets'],
    ] as const)('uses %s scope bucket %s', async (environment, bucket) => {
      const { client, send } = clientAnswering(async () => ({}));

      await storage({ environment, bucket, client }).deleteObject(KEY);

      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: bucket,
        Key: KEY,
      });
    });

    it.each([
      ['no credentials', () => new S3AvatarStorage(undefined, { bucket: 'b' })],
      [
        'no bucket',
        () =>
          new S3AvatarStorage(
            createSeaweedFsS3Client({
              credentials: provider().getSnapshot().seaweedfs,
            }),
          ),
      ],
      [
        'a blank bucket',
        () =>
          new S3AvatarStorage(
            createSeaweedFsS3Client({
              credentials: provider().getSnapshot().seaweedfs,
            }),
            { bucket: '  ' },
          ),
      ],
    ])(
      'answers storage unavailable on every call with %s',
      async (_, build) => {
        const unconfigured = build();

        await expect(
          unconfigured.createUploadUrl({
            objectKey: KEY,
            contentType: 'image/png',
          }),
        ).rejects.toMatchObject({
          code: 'AVATAR_STORAGE_UNAVAILABLE',
          retryable: true,
        });
        await expect(
          unconfigured.describeStagingObject(KEY),
        ).rejects.toMatchObject({
          code: 'AVATAR_STORAGE_UNAVAILABLE',
        });
        await expect(unconfigured.deleteObject(KEY)).rejects.toMatchObject({
          code: 'AVATAR_STORAGE_UNAVAILABLE',
        });
        expect(thrown(() => unconfigured.publicUrl(KEY))).toMatchObject({
          code: 'AVATAR_STORAGE_UNAVAILABLE',
        });
        await expect(
          (async () => {
            for await (const _ of unconfigured.listObjects('users/')) {
              // never reached
            }
          })(),
        ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
      },
    );

    it.each([
      [
        'the Production bucket',
        { bucket: 'aihub-user-assets', stagingBucket: 'aihub-user-assets' },
      ],
      [
        'the Sandbox bucket',
        {
          environment: 'sandbox' as const,
          bucket: 'aihub-sandbox-user-assets',
          stagingBucket: 'aihub-sandbox-user-assets',
        },
      ],
    ])(
      'refuses the final bucket as the staging bucket via %s without fallback',
      async (_source, options) => {
        const { client, send } = clientAnswering(async () => ({}));
        const invalid = storage({ ...options, client });
        const unavailable = { code: 'AVATAR_STORAGE_UNAVAILABLE' };

        await expect(
          invalid.createUploadUrl({ objectKey: KEY, contentType: 'image/png' }),
        ).rejects.toMatchObject(unavailable);
        await expect(invalid.describeStagingObject(KEY)).rejects.toMatchObject(
          unavailable,
        );
        await expect(invalid.describeFinalObject(KEY)).rejects.toMatchObject(
          unavailable,
        );
        await expect(
          invalid.readStagingObject(KEY, '"etag-123"'),
        ).rejects.toMatchObject(unavailable);
        await expect(
          invalid.putFinalObject({
            objectKey: KEY,
            contentType: 'image/png',
            bytes: new Uint8Array([1]),
          }),
        ).rejects.toMatchObject(unavailable);
        await expect(invalid.deleteObject(KEY)).rejects.toMatchObject(
          unavailable,
        );
        await expect(invalid.deleteStagingObject(KEY)).rejects.toMatchObject(
          unavailable,
        );
        expect(thrown(() => invalid.publicUrl(KEY))).toMatchObject(unavailable);
        await expect(
          (async () => {
            for await (const _ of invalid.listObjects('users/')) {
              // never reached
            }
          })(),
        ).rejects.toMatchObject(unavailable);
        await expect(
          (async () => {
            for await (const _ of invalid.listStagingObjects('users/')) {
              // never reached
            }
          })(),
        ).rejects.toMatchObject(unavailable);
        expect(send).not.toHaveBeenCalled();
      },
    );

    it('uses the bucket supplied by the application configuration', async () => {
      const { url } = await storage({
        stagingBucket: 'from-config-bucket',
      }).createUploadUrl({
        objectKey: KEY,
        contentType: 'image/png',
      });

      expect(new URL(url).pathname).toBe(`/from-config-bucket/${KEY}`);
    });

    it('selects the Sandbox staging bucket from the runtime scope', async () => {
      const { url } = await storage({ environment: 'sandbox' }).createUploadUrl(
        {
          objectKey: KEY,
          contentType: 'image/png',
        },
      );
      expect(new URL(url).pathname).toBe(
        `/aihub-sandbox-user-asset-staging/${KEY}`,
      );
    });

    it('reads the staging bytes bound to the etag it read', async () => {
      const { client, send } = clientAnswering(async () => ({
        ContentType: 'image/png',
        Body: {
          transformToByteArray: async () => new Uint8Array([1, 2, 3]),
        },
      }));

      await expect(
        storage({ client }).readStagingObject(KEY, '"etag-123"'),
      ).resolves.toEqual({
        contentType: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
      });
      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: 'aihub-user-asset-staging',
        Key: KEY,
        IfMatch: '"etag-123"',
      });
    });

    it('publishes the re-encoded bytes with the cache header and inline display', async () => {
      const { client, send } = clientAnswering(async () => ({}));
      const bytes = new Uint8Array([7, 8, 9]);

      await storage({ client }).putFinalObject({
        objectKey: KEY,
        contentType: 'image/png',
        bytes,
      });

      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: 'aihub-user-assets',
        Key: KEY,
        Body: bytes,
        ContentLength: 3,
        ContentType: 'image/png',
        ContentDisposition: 'inline',
        CacheControl: 'public, max-age=3600',
      });
    });
  });

  describe('describing an object', () => {
    it('reports what landed including etag', async () => {
      const lastModified = new Date('2026-10-02T09:30:00.000Z');
      const { client, send } = clientAnswering(async () => ({
        ContentType: 'image/webp',
        ContentLength: 2048,
        LastModified: lastModified,
        ETag: '"etag-staging-456"',
      }));

      await expect(
        storage({ client }).describeStagingObject(KEY),
      ).resolves.toEqual({
        contentType: 'image/webp',
        byteSize: 2048,
        lastModified,
        etag: '"etag-staging-456"',
      });
      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: 'aihub-user-asset-staging',
        Key: KEY,
      });
    });

    it.each([
      ['a NotFound error', { name: 'NotFound' }],
      ['a 404 status', { name: 'Unknown', $metadata: { httpStatusCode: 404 } }],
    ])('reports nothing for %s', async (_, error) => {
      const { client } = clientAnswering(async () => {
        throw error;
      });

      await expect(
        storage({ client }).describeStagingObject(KEY),
      ).resolves.toBeUndefined();
    });

    it('maps any other failure to storage unavailable', async () => {
      const { client } = clientAnswering(async () => {
        throw new Error('connect ECONNREFUSED');
      });

      await expect(
        storage({ client }).describeStagingObject(KEY),
      ).rejects.toMatchObject({
        code: 'AVATAR_STORAGE_UNAVAILABLE',
        retryable: true,
      });
    });

    it('does not report a connection reset as a request timeout', async () => {
      const { client } = clientAnswering(async () => {
        throw Object.assign(new Error('socket hang up'), {
          name: 'TimeoutError',
          code: 'ECONNRESET',
        });
      });
      await expect(
        storage({ client }).describeStagingObject(KEY),
      ).rejects.toMatchObject({
        diagnostic: 'object_storage:unavailable',
        retryable: true,
      });
    });
  });

  describe('listing objects', () => {
    const OLD = new Date('2026-10-01T00:00:00.000Z');

    async function collect(
      objects: AsyncIterable<ListedAvatarObject>,
    ): Promise<ListedAvatarObject[]> {
      const all: ListedAvatarObject[] = [];
      for await (const object of objects) {
        all.push(object);
      }
      return all;
    }

    it('follows every page and carries each key with its last-modified time', async () => {
      const pages = [
        {
          Contents: [
            { Key: 'users/a', LastModified: OLD },
            { Key: 'users/b', LastModified: OLD },
          ],
          IsTruncated: true,
          NextContinuationToken: 'page-2',
        },
        {
          Contents: [{ Key: 'users/c', LastModified: OLD }],
          IsTruncated: false,
        },
      ];
      const { client, send } = clientAnswering(async () => pages.shift());

      const listed = await collect(storage({ client }).listObjects('users/'));

      expect(listed).toEqual([
        { objectKey: 'users/a', lastModified: OLD },
        { objectKey: 'users/b', lastModified: OLD },
        { objectKey: 'users/c', lastModified: OLD },
      ]);
      expect(send.mock.calls.map((call) => call[0]?.input)).toEqual([
        { Bucket: 'aihub-user-assets', Prefix: 'users/' },
        {
          Bucket: 'aihub-user-assets',
          Prefix: 'users/',
          ContinuationToken: 'page-2',
        },
      ]);
    });

    it('starts a recovery listing strictly after a saved cursor', async () => {
      const { client, send } = clientAnswering(async () => ({
        Contents: [{ Key: 'users/c', LastModified: OLD }],
        IsTruncated: false,
      }));

      const listed = await collect(
        storage({ client }).listObjects('users/', 'users/b'),
      );

      expect(listed).toEqual([{ objectKey: 'users/c', lastModified: OLD }]);
      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: 'aihub-user-assets',
        Prefix: 'users/',
        StartAfter: 'users/b',
      });
    });

    it('lists an empty bucket as nothing', async () => {
      const { client } = clientAnswering(async () => ({ IsTruncated: false }));

      await expect(
        collect(storage({ client }).listObjects('users/')),
      ).resolves.toEqual([]);
    });

    it('rejects a truncated page that names no continuation token', async () => {
      const { client, send } = clientAnswering(async () => ({
        Contents: [{ Key: 'users/a' }],
        IsTruncated: true,
      }));

      await expect(
        collect(storage({ client }).listObjects('users/')),
      ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('rejects malformed pages during an erasure listing', async () => {
      for (const response of [
        { IsTruncated: false, Contents: [{}] },
        { NextContinuationToken: 'more' },
        { Contents: [{ Key: 'users/a' }] },
        { IsTruncated: true, NextContinuationToken: 'repeated' },
      ]) {
        const { client } = clientAnswering(async () => response);
        await expect(
          collect(
            storage({ client }).listObjects(
              'users/',
              undefined,
              new AbortController().signal,
            ),
          ),
        ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
      }
    });

    it('maps a failed page to storage unavailable', async () => {
      const { client } = clientAnswering(async () => {
        throw new Error('connect ECONNREFUSED');
      });

      await expect(
        collect(storage({ client }).listObjects('users/')),
      ).rejects.toMatchObject({
        code: 'AVATAR_STORAGE_UNAVAILABLE',
        retryable: true,
      });
    });
  });

  describe('deleting an object', () => {
    it('deletes the named key in the Avatar bucket', async () => {
      const { client, send } = clientAnswering(async () => ({}));

      await storage({ client }).deleteObject(KEY);

      expect(send.mock.calls[0]?.[0]?.input).toEqual({
        Bucket: 'aihub-user-assets',
        Key: KEY,
      });
    });

    it('maps a failure to storage unavailable', async () => {
      const { client } = clientAnswering(async () => {
        throw new Error('timeout');
      });

      await expect(storage({ client }).deleteObject(KEY)).rejects.toMatchObject(
        {
          code: 'AVATAR_STORAGE_UNAVAILABLE',
        },
      );
    });
  });
});
