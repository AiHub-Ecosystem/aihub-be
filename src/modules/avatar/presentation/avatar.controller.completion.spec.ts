import { Value } from '@sinclair/typebox/value';

import {
  AvatarResponseSchema,
  AvatarUploadResponseSchema,
} from '@/contracts/avatar/avatar';
import {
  AvatarHarness,
  MiB,
  PUBLIC_ORIGIN,
  REQUEST_ID,
  USER_ID,
  expectErrorCode,
} from '../../../../test/support/avatar/avatar.controller.spec-support';

describe('Avatar upload HTTP flow', () => {
  const harness = new AvatarHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  describe('completing an upload', () => {
    it('records the Avatar from what actually landed and describes it', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(201);
      const publishedBytes = harness.storage.finalBytes.get(objectKey);
      expect(publishedBytes).toBeDefined();
      const body = Value.Parse(AvatarResponseSchema, response.json<unknown>());
      expect(body).toEqual({
        data: {
          asset_id: assetId,
          content_type: 'image/png',
          byte_size: publishedBytes?.byteLength,
          accepted_at: body.data.accepted_at,
          url: `${PUBLIC_ORIGIN}${objectKey}`,
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(harness.repository.avatars.get(USER_ID)).toMatchObject({
        assetId,
        userId: USER_ID,
        objectKey,
        contentType: 'image/png',
        byteSize: publishedBytes?.byteLength,
      });
    });

    it('records one audit event naming the account, action, asset, and request', async () => {
      const { assetId } = await harness.uploadedAsset();

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(201);
      expect(harness.repository.audits).toHaveLength(1);
      expect(harness.repository.audits[0]).toMatchObject({
        action: 'avatar.set',
        assetId,
        requestId: REQUEST_ID,
        userId: USER_ID,
      });
      expect(harness.repository.audits[0]?.occurredAt).toBeInstanceOf(Date);
      const serialized = JSON.stringify(harness.repository.audits);
      expect(serialized).not.toContain('users/');
      expect(serialized).not.toContain('aihub-user-assets');
    });

    it('exposes nothing about storage beyond the public URL', async () => {
      const { assetId } = await harness.uploadedAsset();

      const { url, ...rest } = Value.Parse(
        AvatarResponseSchema,
        (await harness.complete(assetId)).json<unknown>(),
      ).data;

      expect(JSON.stringify(rest)).not.toContain('users/');
      expect(JSON.stringify(rest)).not.toContain('aihub-user-assets');
      expect(url).not.toMatch(/X-Amz|Signature|Credential/);
    });

    it('answers a repeated completion with the same Avatar and 200', async () => {
      const { assetId } = await harness.uploadedAsset();
      const first = await harness.complete(assetId);

      const second = await harness.complete(assetId);

      expect(second.statusCode).toBe(200);
      expect(second.json()).toEqual(first.json());
      expect(harness.repository.audits).toHaveLength(1);
    });

    it('answers not found while the upload has not landed, and records nothing', async () => {
      const response = await harness.requestUpload();
      const assetId = Value.Parse(
        AvatarUploadResponseSchema,
        response.json<unknown>(),
      ).data.asset_id;

      const completed = await harness.complete(assetId);

      expect(completed.statusCode).toBe(404);
      expect(completed.json<unknown>()).toMatchObject({
        error: { code: 'NOT_FOUND' },
      });
      expect(harness.repository.avatars.size).toBe(0);
    });

    it('never reaches another account’s object', async () => {
      const { assetId } = await harness.uploadedAsset();

      const response = await harness.complete(assetId, 'other.token.value');

      expect(response.statusCode).toBe(404);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it.each(['not-an-id', 'ava_short', 'ava_01J0000000000000000000000I'])(
      'refuses the malformed asset id %s',
      async (assetId) => {
        const response = await harness.complete(assetId);

        expect(response.statusCode).toBe(400);
        expectErrorCode(response, 'INVALID_REQUEST');
      },
    );

    it('refuses and deletes an object above 2 MiB', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset({
        contentType: 'image/png',
        byteSize: 2 * MiB + 1,
      });

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(413);
      expectErrorCode(response, 'PAYLOAD_TOO_LARGE');
      expect(harness.storage.stagingDeleted).toEqual([objectKey]);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it.each([
      ['an unsupported type', { contentType: 'image/svg+xml', byteSize: 10 }],
      ['no type', { contentType: undefined, byteSize: 10 }],
      ['no size', { contentType: 'image/png', byteSize: undefined }],
      ['an empty object', { contentType: 'image/png', byteSize: 0 }],
    ])('refuses and deletes an object with %s', async (_, object) => {
      const { assetId, objectKey } = await harness.uploadedAsset(object);

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
      expect(harness.storage.stagingDeleted).toEqual([objectKey]);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it('keeps the refusal when deleting the rejected object fails', async () => {
      const { assetId } = await harness.uploadedAsset({
        contentType: 'image/svg+xml',
        byteSize: 10,
      });
      harness.storage.deleteFails = true;

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
    });

    it('answers a retryable storage-unavailable error when storage fails', async () => {
      const { assetId } = await harness.uploadedAsset();
      harness.storage.unavailable = true;

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(503);
      expectErrorCode(response, 'AVATAR_STORAGE_UNAVAILABLE');
      expect(harness.repository.avatars.size).toBe(0);
    });
  });

  describe('the completion window', () => {
    it('does not start storage work when the ingress deadline has expired', async () => {
      const { assetId } = await harness.uploadedAsset();
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(
          AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
        );
      const describe = jest.spyOn(harness.storage, 'describeStagingObject');
      try {
        const response = await harness.complete(assetId);
        expect(response.statusCode).toBe(503);
        expect(response.json<unknown>()).toMatchObject({
          error: {
            code: 'AVATAR_STORAGE_UNAVAILABLE',
            retryable: true,
          },
        });
        expect(harness.repository.avatars.size).toBe(0);
        expect(describe).not.toHaveBeenCalled();
      } finally {
        timeout.mockRestore();
        describe.mockRestore();
      }
    });

    const MINUTE = 60 * 1000;

    it('adopts an object that is just inside the hour', async () => {
      const { assetId } = await harness.uploadedAsset({
        lastModified: new Date(Date.now() - 59 * MINUTE),
      });

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(201);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(assetId);
    });

    it('answers not found for an object older than an hour, and deletes it', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset({
        lastModified: new Date(Date.now() - 61 * MINUTE),
      });

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(404);
      expectErrorCode(response, 'NOT_FOUND');
      expect(harness.storage.stagingDeleted).toEqual([objectKey]);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it('answers not found when storage does not report the object age', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset({
        lastModified: undefined,
      });

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(404);
      expect(harness.storage.stagingDeleted).toEqual([objectKey]);
      expect(harness.repository.avatars.size).toBe(0);
    });

    it('keeps the refusal when deleting the expired object fails', async () => {
      const { assetId } = await harness.uploadedAsset({
        lastModified: new Date(Date.now() - 2 * 60 * MINUTE),
      });
      harness.storage.deleteFails = true;

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(404);
    });

    it('keeps the previous Avatar when a replacement has expired', async () => {
      const previous = await harness.uploadedAsset();
      await harness.complete(previous.assetId);
      const next = await harness.uploadedAsset({
        lastModified: new Date(Date.now() - 3 * 60 * MINUTE),
      });
      harness.storage.deleted.length = 0;
      harness.storage.stagingDeleted.length = 0;

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(404);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        previous.assetId,
      );
      expect(harness.storage.objects.has(previous.objectKey)).toBe(true);
      expect(harness.storage.stagingDeleted).toEqual([next.objectKey]);
    });

    it('still answers a repeated completion of a recorded asset, however old', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();
      await harness.complete(assetId);
      harness.storage.objects.set(objectKey, {
        contentType: 'image/png',
        byteSize: 1234,
        lastModified: new Date(0),
      });

      const response = await harness.complete(assetId);

      expect(response.statusCode).toBe(200);
      expect(
        Value.Parse(AvatarResponseSchema, response.json<unknown>()).data
          .asset_id,
      ).toBe(assetId);
    });
  });
});
