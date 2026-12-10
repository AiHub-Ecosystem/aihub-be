import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';

import {
  KEY,
  clientAnswering,
  provider,
  storage,
  thrown,
} from '../../../../test/support/avatar/s3-avatar.storage.spec-support';
import { S3AvatarStorage } from './s3-avatar.storage';

describe('S3AvatarStorage', () => {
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
});
