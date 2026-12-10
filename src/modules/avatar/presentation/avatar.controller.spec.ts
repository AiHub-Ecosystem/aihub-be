import { Value } from '@sinclair/typebox/value';

import { AvatarUploadResponseSchema } from '@/contracts/avatar/avatar';
import {
  AvatarHarness,
  MiB,
  REQUEST_ID,
  UPLOAD_URL,
  USER_ID,
} from '../../../../test/support/avatar/avatar.controller.spec-support';

describe('Avatar upload HTTP flow', () => {
  const harness = new AvatarHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  describe('requesting an upload URL', () => {
    it('signs one object under the caller and returns how to send it', async () => {
      const response = await harness.requestUpload();

      expect(response.statusCode).toBe(201);
      expect(response.headers['cache-control']).toBe('no-store');
      const body = Value.Parse(
        AvatarUploadResponseSchema,
        response.json<unknown>(),
      );
      expect(body.data.asset_id).toMatch(/^ava_[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(body).toEqual({
        data: {
          asset_id: body.data.asset_id,
          upload_url: UPLOAD_URL,
          method: 'PUT',
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': '1234',
            'Cache-Control': 'public, max-age=3600',
          },
          expires_at: '2099-01-01T00:00:00.000Z',
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(harness.storage.signed).toEqual([
        {
          objectKey: `users/${USER_ID}/avatar/${body.data.asset_id}/original`,
          contentType: 'image/png',
        },
      ]);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it.each([
      ['an SVG', { content_type: 'image/svg+xml', byte_size: 10 }],
      ['a GIF', { content_type: 'image/gif', byte_size: 10 }],
      ['a zero size', { content_type: 'image/png', byte_size: 0 }],
      ['a fractional size', { content_type: 'image/png', byte_size: 1.5 }],
      [
        'an unknown field',
        { content_type: 'image/png', byte_size: 1, key: 'x' },
      ],
      ['a missing type', { byte_size: 10 }],
    ])('refuses %s without signing anything', async (_, body) => {
      const response = await harness.requestUpload(body);

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(harness.storage.signed).toEqual([]);
    });

    it('refuses a declared size above 2 MiB as too large', async () => {
      const response = await harness.requestUpload({
        content_type: 'image/jpeg',
        byte_size: 2 * MiB + 1,
      });

      expect(response.statusCode).toBe(413);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'PAYLOAD_TOO_LARGE' },
      });
      expect(harness.storage.signed).toEqual([]);
    });

    it('accepts exactly 2 MiB', async () => {
      const response = await harness.requestUpload({
        content_type: 'image/webp',
        byte_size: 2 * MiB,
      });

      expect(response.statusCode).toBe(201);
    });

    it('mints a URL for an account that already has an Avatar, to replace it', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);

      const response = await harness.requestUpload();

      expect(response.statusCode).toBe(201);
    });

    it('refuses a further open URL past the per-account ceiling with 429', async () => {
      await harness.requestUpload();
      await harness.requestUpload();
      await harness.requestUpload();

      const response = await harness.requestUpload();

      expect(response.statusCode).toBe(429);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED', retryable: true },
      });
    });

    it('answers a retryable storage-unavailable error when storage fails', async () => {
      harness.storage.unavailable = true;

      const response = await harness.requestUpload();

      expect(response.statusCode).toBe(503);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'AVATAR_STORAGE_UNAVAILABLE',
          retryable: true,
        },
      });
    });
  });
});
