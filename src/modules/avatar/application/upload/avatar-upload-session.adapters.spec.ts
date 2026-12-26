import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import { InMemoryAvatarRepository } from '@/modules/avatar/testing/in-memory-avatar.repository';
import {
  ASSET,
  FakeStorage,
  NOW,
  USER,
  deferred,
} from '../../../../../test/support/avatar/avatar-upload.service.spec-support';
import { AvatarCoreRepositoryAdapter } from './avatar-upload-session.adapters';
import { AvatarCoreStorageAdapter } from './avatar-upload-session.storage-adapter';
import {
  AVATAR_COMPLETION_DEADLINE_MS,
  AVATAR_COMPLETION_LOCK_TRANSACTION_TIMEOUT_MS,
  AVATAR_PUBLICATION_HOLD_TIMEOUT_MS,
} from './avatar-upload.policy';

const KEY = avatarObjectKey(USER, ASSET);
const PREFIX = `users/${USER}/avatar/`;
const LATER = new Date(NOW.getTime() + AVATAR_PUBLICATION_HOLD_TIMEOUT_MS);
const owner = {
  assetId: ASSET,
  endUserId: USER,
  environment: 'production',
} as const;

function setup() {
  const repository = new InMemoryAvatarRepository();
  const storage = new FakeStorage();
  const storageAdapter = new AvatarCoreStorageAdapter(storage, () => NOW);
  const adapter = new AvatarCoreRepositoryAdapter(
    repository,
    () => NOW,
    storageAdapter,
  );
  const publish = () =>
    storageAdapter.publishObject({
      environment: 'production',
      stagingKey: KEY,
      publishedKey: KEY,
      contentType: 'image/png',
      bytes: new Uint8Array([1]),
    });
  const mark = (publicationStartedAt: Date) =>
    adapter.markPublished({
      owner,
      now: publicationStartedAt,
      publicationStartedAt,
      imageUrl: KEY,
    });
  return { repository, storage, adapter, publish, mark };
}

/** Lets the recovery's promise chain run without moving the fake clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

async function expire(): Promise<void> {
  jest.advanceTimersByTime(AVATAR_PUBLICATION_HOLD_TIMEOUT_MS);
  await settle();
}

describe('AvatarCoreRepositoryAdapter abandoned publication (#2585)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('expires after every caller has given up and before the lock transaction does', () => {
    expect(AVATAR_PUBLICATION_HOLD_TIMEOUT_MS).toBeGreaterThan(
      AVATAR_COMPLETION_DEADLINE_MS,
    );
    expect(AVATAR_PUBLICATION_HOLD_TIMEOUT_MS).toBeLessThan(
      AVATAR_COMPLETION_LOCK_TRANSACTION_TIMEOUT_MS,
    );
  });

  it('holds the publication until the deadline, then frees the gate, lock and reservation', async () => {
    const { repository, adapter, publish, mark } = setup();
    await expect(adapter.beginPublication({ owner, now: NOW })).resolves.toBe(
      'started',
    );
    let lockFreed = false;
    const waiting = repository.withUserLock(USER, async () => {
      lockFreed = true;
    });

    jest.advanceTimersByTime(AVATAR_PUBLICATION_HOLD_TIMEOUT_MS - 1);
    await settle();
    await expect(adapter.beginPublication({ owner, now: NOW })).resolves.toBe(
      'in_progress',
    );
    expect(lockFreed).toBe(false);
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(true);

    jest.advanceTimersByTime(1);
    await settle();
    expect(lockFreed).toBe(true);
    await waiting;
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(false);

    await expect(adapter.beginPublication({ owner, now: LATER })).resolves.toBe(
      'started',
    );
    await publish();
    await expect(mark(LATER)).resolves.toMatchObject({
      assetId: ASSET,
      created: true,
    });
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(false);
  });

  it('keeps the reservation when the origin write is unresolved at the deadline', async () => {
    const { repository, storage, adapter, publish, mark } = setup();
    const started = deferred();
    const landed = deferred();
    storage.copyGate = { started: started.resolve, wait: landed.promise };
    await adapter.beginPublication({ owner, now: NOW });
    const publishing = publish();
    await started.promise;

    await expire();
    // The lock is free, but erasure must still see the outstanding write.
    await repository.withUserLock(USER, async () => undefined);
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(true);

    landed.resolve();
    await publishing;
    await expect(mark(NOW)).resolves.toBeUndefined();
    await adapter.releasePublication(owner, NOW);
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(true);
    expect(repository.avatars.size).toBe(0);
  });

  it('ignores a late caller whose publication was replaced by a newer one', async () => {
    const { repository, adapter, publish, mark } = setup();
    await adapter.beginPublication({ owner, now: NOW });
    await expire();
    await adapter.beginPublication({ owner, now: LATER });

    await adapter.releasePublication(owner, NOW, undefined, true);
    await expect(mark(NOW)).resolves.toBeUndefined();
    expect(await repository.hasPendingPublicWrite(PREFIX)).toBe(true);

    await publish();
    await expect(mark(LATER)).resolves.toMatchObject({ created: true });
  });

  it('leaves no timer behind once the caller finishes', async () => {
    const { adapter, publish, mark } = setup();
    await adapter.beginPublication({ owner, now: NOW });
    await adapter.releasePublication(owner, NOW, undefined, true);
    await adapter.beginPublication({ owner, now: NOW });
    await publish();
    await mark(NOW);
    expect(jest.getTimerCount()).toBe(0);
  });
});
