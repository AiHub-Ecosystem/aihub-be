import {
  KEY,
  storage,
  thrown,
} from '../../../../test/support/avatar/s3-avatar.storage.spec-support';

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
});
