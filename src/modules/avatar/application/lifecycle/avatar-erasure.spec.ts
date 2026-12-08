import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import { InMemoryAvatarRepository } from '@/modules/avatar/testing/in-memory-avatar.repository';
import { AvatarErasure } from './avatar-erasure';

const userId = 'usr_00000000000000000000000001';
const anotherUserId = 'usr_00000000000000000000000002';
const assetId = 'ava_00000000000000000000000001';
const key = avatarObjectKey(userId, assetId);
const oldKey = avatarObjectKey(userId, 'ava_00000000000000000000000002');
const foreignKey = avatarObjectKey(anotherUserId, assetId);
const unrelatedKey = `users/${userId}/avatar/unrelated`;
const avatar = {
  assetId,
  userId,
  objectKey: key,
  contentType: 'image/png',
  byteSize: 8,
  acceptedAt: new Date(0),
} as const;

function setup(objects: string[] = [key]) {
  const repository = new InMemoryAvatarRepository();
  repository.accountStatuses.set(userId, 'closed');
  repository.avatars.set(userId, avatar);
  const origin = new Set(objects);
  const storage = {
    async describeFinalObject(objectKey: string) {
      await Promise.resolve();
      return origin.has(objectKey)
        ? { contentType: 'image/png', byteSize: 8, lastModified: new Date(0) }
        : undefined;
    },
    async deleteObject(objectKey: string) {
      await Promise.resolve();
      origin.delete(objectKey);
    },
    async *listObjects() {
      await Promise.resolve();
      for (const objectKey of origin) {
        yield { objectKey, lastModified: new Date(0) };
      }
    },
  };
  return { repository, origin, storage };
}

it('resumes when origin deletion committed but the record removal failed', async () => {
  const { repository, origin, storage } = setup();
  const erasure = new AvatarErasure(repository, storage);
  repository.beforeNextChange = () => {
    throw new Error('database unavailable');
  };
  await expect(erasure.erase(userId)).resolves.toBe('failed');
  expect(origin.has(key)).toBe(false);
  await expect(repository.findByUser(userId)).resolves.toEqual(avatar);
  await expect(erasure.erase(userId)).resolves.toBe('erased');
  await expect(repository.findByUser(userId)).resolves.toBeUndefined();
  await expect(erasure.erase(userId)).resolves.toBe('already absent');
});

it('keeps the current record if storage cannot confirm deletion', async () => {
  const { repository, origin, storage } = setup();
  const deletion = jest.spyOn(storage, 'deleteObject');
  deletion.mockRejectedValueOnce(new Error('forbidden'));
  deletion.mockResolvedValueOnce(undefined);
  const erasure = new AvatarErasure(repository, storage);
  for (const status of ['failed', 'failed']) {
    await expect(erasure.erase(userId)).resolves.toBe(status);
    expect(origin.has(key)).toBe(true);
    await expect(repository.findByUser(userId)).resolves.toEqual(avatar);
  }
  await expect(erasure.erase(userId)).resolves.toBe('erased');
});

it('erases historical public objects even without a current record', async () => {
  const { repository, origin, storage } = setup([
    oldKey,
    foreignKey,
    unrelatedKey,
  ]);
  repository.avatars.delete(userId);
  const erasure = new AvatarErasure(repository, storage);
  await expect(erasure.erase(userId)).resolves.toBe('erased');
  expect([...origin]).toEqual([foreignKey, unrelatedKey]);
  await expect(erasure.erase(userId)).resolves.toBe('already absent');
});

it('removes confirmed keys before a later listing page fails', async () => {
  const { repository, origin, storage } = setup([key, oldKey]);
  const listing = jest
    .spyOn(storage, 'listObjects')
    .mockImplementationOnce(async function* () {
      await Promise.resolve();
      yield { objectKey: oldKey, lastModified: new Date(0) };
      throw new Error('later page unavailable');
    });
  const erasure = new AvatarErasure(repository, storage);
  await expect(erasure.erase(userId)).resolves.toBe('failed');
  expect(origin.size).toBe(0);
  await expect(repository.findByUser(userId)).resolves.toEqual(avatar);
  listing.mockRestore();
  await expect(erasure.erase(userId)).resolves.toBe('erased');
});

it('makes progress on a bounded batch and retains the record until the last pass', async () => {
  const historical = Array.from({ length: 20 }, (_, index) =>
    avatarObjectKey(userId, `ava_${String(index + 2).padStart(26, '0')}`),
  );
  const { repository, origin, storage } = setup([key, ...historical]);
  const erasure = new AvatarErasure(repository, storage);
  await expect(erasure.erase(userId)).resolves.toBe('in progress');
  expect(origin.size).toBe(1);
  await expect(repository.findByUser(userId)).resolves.toEqual(avatar);
  await expect(erasure.erase(userId)).resolves.toBe('erased');
  expect(origin.size).toBe(0);
  await expect(repository.findByUser(userId)).resolves.toBeUndefined();
});
