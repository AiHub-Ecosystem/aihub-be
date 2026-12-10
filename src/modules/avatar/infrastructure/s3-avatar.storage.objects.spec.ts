import type { ListedAvatarObject } from '@/modules/avatar/application/avatar-storage.port';

import {
  KEY,
  clientAnswering,
  storage,
} from '../../../../test/support/avatar/s3-avatar.storage.spec-support';

describe('S3AvatarStorage', () => {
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
