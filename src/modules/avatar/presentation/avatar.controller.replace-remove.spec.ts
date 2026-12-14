import { Value } from '@sinclair/typebox/value';

import { AvatarResponseSchema } from '@/contracts/avatar/avatar';
import {
  AvatarHarness,
  REQUEST_ID,
  USER_ID,
  expectErrorCode,
  storageUnavailable,
} from '../../../../test/support/avatar/avatar.controller.spec-support';

describe('Avatar upload HTTP flow', () => {
  const harness = new AvatarHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());

  function swapInWinner(
    winner: { readonly assetId: string; readonly objectKey: string },
    deleteCurrent: boolean,
  ): void {
    harness.repository.beforeNextChange = () => {
      const winnerObject = harness.storage.stagingObjects.get(winner.objectKey);
      if (winnerObject !== undefined)
        harness.storage.objects.set(winner.objectKey, winnerObject);
      const current = harness.repository.avatars.get(USER_ID);
      if (current !== undefined) {
        if (deleteCurrent) {
          harness.storage.objects.delete(current.objectKey);
          harness.storage.finalBytes.delete(current.objectKey);
        }
        harness.repository.avatars.set(USER_ID, {
          ...current,
          assetId: winner.assetId,
          objectKey: winner.objectKey,
        });
      }
    };
  }

  describe('replacing an Avatar', () => {
    async function currentAvatar(): Promise<{
      assetId: string;
      objectKey: string;
    }> {
      const uploaded = await harness.uploadedAsset();
      await harness.complete(uploaded.assetId);
      harness.storage.deleted.length = 0;
      harness.storage.stagingDeleted.length = 0;
      return uploaded;
    }

    it('swaps in the new Avatar and deletes the previous object', async () => {
      const previous = await currentAvatar();
      const next = await harness.uploadedAsset({
        contentType: 'image/webp',
        byteSize: 99,
      });

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(201);
      const publishedBytes = harness.storage.finalBytes.get(next.objectKey);
      expect(
        Value.Parse(AvatarResponseSchema, response.json<unknown>()).data,
      ).toMatchObject({
        asset_id: next.assetId,
        content_type: 'image/webp',
        byte_size: publishedBytes?.byteLength,
      });
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        next.assetId,
      );
      expect(harness.storage.deleted).toEqual([previous.objectKey]);
      expect(harness.storage.objects.has(previous.objectKey)).toBe(false);
      expect(harness.storage.objects.has(next.objectKey)).toBe(true);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
        'avatar.replaced',
      ]);
      expect(harness.repository.audits.at(-1)).toMatchObject({
        assetId: next.assetId,
        requestId: REQUEST_ID,
        userId: USER_ID,
      });
    });

    it('keeps the previous Avatar when the replacement is refused', async () => {
      const previous = await currentAvatar();
      const next = await harness.uploadedAsset({
        contentType: 'image/svg+xml',
        byteSize: 10,
      });

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(400);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        previous.assetId,
      );
      expect(harness.storage.stagingDeleted).toEqual([next.objectKey]);
      expect(harness.storage.objects.has(previous.objectKey)).toBe(true);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
      ]);
    });

    it('commits replacement when previous-object cleanup fails', async () => {
      const previous = await currentAvatar();
      const next = await harness.uploadedAsset();
      harness.storage.deleteFails = true;

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(201);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        next.assetId,
      );
      expect(harness.storage.objects.has(previous.objectKey)).toBe(true);
      expect(harness.storage.objects.has(next.objectKey)).toBe(true);
    });

    it('answers not found for an asset that was already replaced', async () => {
      const previous = await currentAvatar();
      const next = await harness.uploadedAsset();
      await harness.complete(next.assetId);

      const response = await harness.complete(previous.assetId);

      expect(response.statusCode).toBe(404);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        next.assetId,
      );
    });

    it('answers AVATAR_CHANGED and deletes its own object when another change wins', async () => {
      await currentAvatar();
      const next = await harness.uploadedAsset();
      const winner = await harness.uploadedAsset();
      swapInWinner(winner, true);

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(409);
      expectErrorCode(response, 'AVATAR_CHANGED');
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        winner.assetId,
      );
      expect(harness.storage.objects.has(next.objectKey)).toBe(false);
      expect(harness.storage.objects.has(winner.objectKey)).toBe(true);
    });

    it('treats a concurrent completion of the same asset as a repeat, not a lost race', async () => {
      const previous = await currentAvatar();
      const next = await harness.uploadedAsset();
      harness.repository.beforeNextChange = () => {
        const current = harness.repository.avatars.get(USER_ID);
        if (current !== undefined) {
          harness.storage.objects.delete(current.objectKey);
          harness.storage.finalBytes.delete(current.objectKey);
          harness.repository.avatars.set(USER_ID, {
            ...current,
            assetId: next.assetId,
            objectKey: next.objectKey,
          });
        }
      };

      const response = await harness.complete(next.assetId);

      expect(response.statusCode).toBe(200);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        next.assetId,
      );
      expect(harness.storage.objects.has(next.objectKey)).toBe(true);
      expect(harness.storage.objects.has(previous.objectKey)).toBe(false);
    });

    it('answers AVATAR_CHANGED when two first uploads race', async () => {
      const mine = await harness.uploadedAsset();
      const winner = await harness.uploadedAsset();
      harness.repository.beforeNextChange = () => {
        const winnerObject = harness.storage.stagingObjects.get(
          winner.objectKey,
        );
        if (winnerObject !== undefined)
          harness.storage.objects.set(winner.objectKey, winnerObject);
        harness.repository.avatars.set(USER_ID, {
          assetId: winner.assetId,
          userId: USER_ID,
          objectKey: winner.objectKey,
          contentType: 'image/png',
          byteSize: 1234,
          acceptedAt: new Date(),
        });
      };

      const response = await harness.complete(mine.assetId);

      expect(response.statusCode).toBe(409);
      expectErrorCode(response, 'AVATAR_CHANGED');
      expect(harness.storage.objects.has(mine.objectKey)).toBe(false);
      expect(harness.storage.objects.has(winner.objectKey)).toBe(true);
    });
  });

  describe('removing an Avatar', () => {
    it('removes the record when the request deadline interrupts object cleanup', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();
      await harness.complete(assetId);
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(
          AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
        );
      const remove = jest
        .spyOn(harness.storage, 'deleteObject')
        .mockImplementation(async (_key, signal) => {
          if (signal?.aborted === true) throw storageUnavailable();
          throw new Error('caller deadline did not reach storage');
        });
      try {
        const response = await harness.app.inject({
          method: 'DELETE',
          url: '/v1/me/avatar',
          headers: { authorization: 'Bearer valid.token.value' },
        });
        expect(response.statusCode).toBe(204);
        expect(harness.repository.avatars.has(USER_ID)).toBe(false);
        expect(harness.storage.objects.has(objectKey)).toBe(true);
      } finally {
        timeout.mockRestore();
        remove.mockRestore();
      }
    });

    function remove(token = 'valid.token.value') {
      return harness.app.inject({
        method: 'DELETE',
        url: '/v1/me/avatar',
        headers: { authorization: `Bearer ${token}` },
      });
    }

    it('deletes the object and the record', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();
      await harness.complete(assetId);

      const response = await remove();

      expect(response.statusCode).toBe(204);
      expect(response.body).toBe('');
      expect(harness.repository.avatars.size).toBe(0);
      expect(harness.storage.objects.has(objectKey)).toBe(false);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
        'avatar.removed',
      ]);
      expect(harness.repository.audits.at(-1)).toMatchObject({
        assetId,
        requestId: REQUEST_ID,
        userId: USER_ID,
      });
      expect(harness.repository.audits.at(-1)?.occurredAt).toBeInstanceOf(Date);
    });

    it('succeeds for an account without an Avatar', async () => {
      const response = await remove();

      expect(response.statusCode).toBe(204);
      expect(harness.storage.deleted).toEqual([]);
      expect(harness.repository.audits).toEqual([]);
    });

    it('is idempotent', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);

      expect((await remove()).statusCode).toBe(204);
      expect((await remove()).statusCode).toBe(204);
      expect(harness.repository.avatars.size).toBe(0);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
        'avatar.removed',
      ]);
    });

    it('removes the record when object cleanup fails', async () => {
      const { assetId, objectKey } = await harness.uploadedAsset();
      await harness.complete(assetId);
      harness.storage.deleteFails = true;

      const response = await remove();

      expect(response.statusCode).toBe(204);
      expect(harness.repository.avatars.has(USER_ID)).toBe(false);
      expect(harness.storage.objects.has(objectKey)).toBe(true);
    });

    it('answers AVATAR_CHANGED and keeps an Avatar swapped in meanwhile', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);
      const winner = await harness.uploadedAsset();
      swapInWinner(winner, false);

      const response = await remove();

      expect(response.statusCode).toBe(409);
      expectErrorCode(response, 'AVATAR_CHANGED');
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(
        winner.assetId,
      );
      expect(harness.storage.objects.has(winner.objectKey)).toBe(true);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
      ]);
    });

    it('treats a concurrent removal as done', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);
      harness.repository.beforeNextChange = () => {
        harness.repository.avatars.delete(USER_ID);
      };

      const response = await remove();

      expect(response.statusCode).toBe(204);
      expect(harness.repository.avatars.size).toBe(0);
      expect(harness.repository.audits.map(({ action }) => action)).toEqual([
        'avatar.set',
      ]);
    });

    it('only ever removes the caller own Avatar', async () => {
      const { assetId } = await harness.uploadedAsset();
      await harness.complete(assetId);

      const response = await remove('other.token.value');

      expect(response.statusCode).toBe(204);
      expect(harness.repository.avatars.get(USER_ID)?.assetId).toBe(assetId);
      expect(harness.storage.deleted).toEqual([]);
    });
  });
});
