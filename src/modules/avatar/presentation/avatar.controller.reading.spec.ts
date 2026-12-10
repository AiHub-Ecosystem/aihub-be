import { Value } from '@sinclair/typebox/value';

import {
  AvatarResponseSchema,
  ReadAvatarResponseSchema,
} from '@/contracts/avatar/avatar';
import {
  AvatarHarness,
  PUBLIC_ORIGIN,
  REQUEST_ID,
  UPLOADS_URL,
} from '../../../../test/support/avatar/avatar.controller.spec-support';

describe('Avatar upload HTTP flow', () => {
  const harness = new AvatarHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  describe('reading the Avatar', () => {
    function read(token = 'valid.token.value') {
      return harness.app.inject({
        method: 'GET',
        url: '/v1/me/avatar',
        headers: { authorization: `Bearer ${token}` },
      });
    }

    it('answers no Avatar as a normal success without touching storage', async () => {
      harness.storage.unavailable = true;

      const response = await read();

      expect(response.statusCode).toBe(200);
      const body = Value.Parse(
        ReadAvatarResponseSchema,
        response.json<unknown>(),
      );
      expect(body).toEqual({
        data: { avatar: null },
        meta: { request_id: REQUEST_ID },
      });
    });

    it('describes the Avatar with its public URL', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();
      await harness.complete(assetId);

      const response = await read();

      expect(response.statusCode).toBe(200);
      const body = Value.Parse(
        ReadAvatarResponseSchema,
        response.json<unknown>(),
      );
      const avatar = body.data.avatar;
      if (avatar === null) throw new Error('expected an Avatar');
      const publishedBytes = harness.storage.finalBytes.get(objectKey);
      expect(body.data.avatar).toEqual({
        asset_id: assetId,
        content_type: 'image/png',
        byte_size: publishedBytes?.byteLength,
        accepted_at: avatar.accepted_at,
        url: `${PUBLIC_ORIGIN}${objectKey}`,
      });
    });

    it('returns the same URL the completion returned', async () => {
      const { assetId } = await harness.uploadedAsset();
      const completed = Value.Parse(
        AvatarResponseSchema,
        (await harness.complete(assetId)).json<unknown>(),
      ).data;

      const read_ = Value.Parse(
        ReadAvatarResponseSchema,
        (await read()).json<unknown>(),
      ).data.avatar;

      expect(read_).toEqual(completed);
    });

    it('answers storage unavailable only when there is an Avatar to describe', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);
      harness.storage.unavailable = true;

      const response = await read();

      expect(response.statusCode).toBe(503);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'AVATAR_STORAGE_UNAVAILABLE' },
      });
    });

    it('only ever reads the caller own Avatar', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);

      const response = await read('other.token.value');

      expect(response.statusCode).toBe(200);
      expect(
        Value.Parse(ReadAvatarResponseSchema, response.json<unknown>()).data
          .avatar,
      ).toBeNull();
    });
  });

  describe('authentication', () => {
    it.each([
      ['no token', undefined],
      ['an invalid token', 'Bearer nope'],
    ])('refuses %s on every route', async (_, authorization) => {
      const headers = authorization === undefined ? {} : { authorization };
      const upload = await harness.app.inject({
        method: 'POST',
        url: UPLOADS_URL,
        headers,
        payload: { content_type: 'image/png', byte_size: 1 },
      });
      const completion = await harness.app.inject({
        method: 'POST',
        url: `${UPLOADS_URL}/ava_01J00000000000000000000077/complete`,
        headers,
      });

      const removal = await harness.app.inject({
        method: 'DELETE',
        url: '/v1/me/avatar',
        headers,
      });
      const reading = await harness.app.inject({
        method: 'GET',
        url: '/v1/me/avatar',
        headers,
      });

      expect(upload.statusCode).toBe(401);
      expect(completion.statusCode).toBe(401);
      expect(removal.statusCode).toBe(401);
      expect(reading.statusCode).toBe(401);
      expect(harness.storage.signed).toEqual([]);
      expect(harness.storage.deleted).toEqual([]);
    });

    it('refuses an account that is not active before any URL is minted', async () => {
      harness.accountStatus = 'disabled';

      const response = await harness.requestUpload();

      expect(response.statusCode).toBe(401);
      expect(harness.storage.signed).toEqual([]);
    });

    it('refuses an account that is not active before anything is deleted', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);
      harness.accountStatus = 'disabled';

      const response = await harness.app.inject({
        method: 'DELETE',
        url: '/v1/me/avatar',
        headers: { authorization: 'Bearer valid.token.value' },
      });

      expect(response.statusCode).toBe(401);
      expect(harness.repository.avatars.size).toBe(1);
      expect(harness.storage.deleted).toEqual([]);
    });
  });
});
