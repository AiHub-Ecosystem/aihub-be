import {
  ASSET,
  NOW,
  REQUEST_ID,
  USER,
  deferred,
  pngBytes,
  seedPreviousAvatar,
  setup,
} from '../../../../../test/support/avatar/avatar-upload.service.spec-support';

describe('AvatarUploadService private staging', () => {
  it('does not copy when the completion deadline aborts before publication', async () => {
    const { service, storage } = await setup();
    const deadline = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());
    try {
      await expect(
        service.completeUpload({
          userId: USER,
          assetId: ASSET,
          requestId: REQUEST_ID,
        }),
      ).rejects.toMatchObject({ code: 'AVATAR_STORAGE_UNAVAILABLE' });
      expect(storage.calls).not.toContain('check-staging');
      expect(storage.calls).not.toContain('read-staging');
    } finally {
      deadline.mockRestore();
    }
  });

  it('does not copy when the early staging check fails', async () => {
    const { service, storage } = await setup();
    storage.staging.clear();
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(storage.calls).not.toContain('copy');
  });

  it('discards both copies when another first upload wins the record race', async () => {
    const { service, storage, repository, objectKey } = await setup();
    const winnerId = 'ava_01J00000000000000000000002';
    const winnerKey = `users/${USER}/avatar/${winnerId}/original`;
    repository.beforeNextChange = () => {
      repository.avatars.set(USER, {
        assetId: winnerId,
        userId: USER,
        objectKey: winnerKey,
        contentType: 'image/png',
        byteSize: 1,
        acceptedAt: NOW,
      });
    };
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).rejects.toMatchObject({ code: 'AVATAR_CHANGED' });
    expect(storage.final.has(objectKey)).toBe(false);
    expect(storage.staging.has(objectKey)).toBe(false);
  });

  it('discards both copies when another replacement wins the conditional update', async () => {
    const { service, storage, repository, objectKey } = await setup();
    const previousId = 'ava_01J00000000000000000000002';
    const winnerId = 'ava_01J00000000000000000000003';
    const previousKey = `users/${USER}/avatar/${previousId}/original`;
    const winnerKey = `users/${USER}/avatar/${winnerId}/original`;
    const previous = {
      assetId: previousId,
      userId: USER,
      objectKey: previousKey,
      contentType: 'image/png' as const,
      byteSize: 1,
      acceptedAt: NOW,
    };
    repository.avatars.set(USER, previous);
    repository.beforeNextChange = () =>
      repository.avatars.set(USER, {
        ...previous,
        assetId: winnerId,
        objectKey: winnerKey,
      });
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).rejects.toMatchObject({ code: 'AVATAR_CHANGED' });
    expect(storage.final.has(objectKey)).toBe(false);
    expect(storage.staging.has(objectKey)).toBe(false);
  });

  it('keeps a candidate adopted while losing-completion cleanup waits', async () => {
    const { service, storage, repository, objectKey } = await setup();
    const previousId = 'ava_01J00000000000000000000002';
    const firstWinnerId = 'ava_01J00000000000000000000003';
    const secondWinnerId = 'ava_01J00000000000000000000004';
    const previousKey = `users/${USER}/avatar/${previousId}/original`;
    const firstWinnerKey = `users/${USER}/avatar/${firstWinnerId}/original`;
    const previous = {
      assetId: previousId,
      userId: USER,
      objectKey: previousKey,
      contentType: 'image/png' as const,
      byteSize: 1,
      acceptedAt: NOW,
    };
    repository.avatars.set(USER, previous);
    storage.final.set(previousKey, {
      contentType: previous.contentType,
      byteSize: previous.byteSize,
      lastModified: NOW,
    });
    const cleanupStarted = deferred();
    const cleanupGate = deferred();
    repository.beforeNextChange = () => {
      repository.avatars.set(USER, {
        ...previous,
        assetId: firstWinnerId,
        objectKey: firstWinnerKey,
      });
      repository.beforeNextLock = async () => {
        cleanupStarted.resolve();
        await cleanupGate.promise;
      };
    };

    const losing = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    await cleanupStarted.promise;

    const secondKey = `users/${USER}/avatar/${secondWinnerId}/original`;
    storage.staging.set(secondKey, {
      contentType: 'image/png',
      byteSize: 12,
      lastModified: NOW,
    });
    storage.stagingBytes.set(secondKey, await pngBytes());
    await service.completeUpload({
      userId: USER,
      assetId: secondWinnerId,
      requestId: REQUEST_ID,
    });
    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });

    cleanupGate.resolve();
    await expect(losing).rejects.toMatchObject({ code: 'AVATAR_CHANGED' });
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
    expect(storage.final.has(objectKey)).toBe(true);
    expect(storage.finalBytes.has(objectKey)).toBe(true);
  });

  it('deletes final and staging when the final check fails', async () => {
    const { service, storage, objectKey } = await setup();
    storage.failFinalCheck = true;
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(storage.final.has(objectKey)).toBe(false);
    expect(storage.staging.has(objectKey)).toBe(false);
  });

  it('lets completion succeed when post-record staging cleanup fails', async () => {
    const { service, storage, repository } = await setup();
    storage.failStagingDelete = true;
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).resolves.toMatchObject({ created: true });
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
  });

  it('commits avatar changes before best-effort object cleanup', async () => {
    const { service, storage, repository } = await setup();
    const previous = seedPreviousAvatar(repository, storage);
    storage.failFinalDelete = true;

    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).resolves.toMatchObject({ created: true });
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
    expect(storage.final.has(previous.objectKey)).toBe(true);

    await service.removeAvatar({ userId: USER, requestId: REQUEST_ID });
    expect(repository.avatars.has(USER)).toBe(false);
    expect(storage.final.has(`users/${USER}/avatar/${ASSET}/original`)).toBe(
      true,
    );
  });

  it('keeps a committed replacement successful when cleanup coordination fails', async () => {
    const { service, storage, repository } = await setup();
    const previous = seedPreviousAvatar(repository, storage);
    jest
      .spyOn(repository, 'recordedObjectKeys')
      .mockRejectedValueOnce(new Error('cleanup guard unavailable'));

    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).resolves.toMatchObject({ created: true });
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
    expect(storage.final.has(previous.objectKey)).toBe(true);
  });

  it('retries a copy left behind before the record write', async () => {
    const { service, storage, objectKey } = await setup();
    storage.final.set(objectKey, {
      contentType: 'image/png',
      byteSize: 12,
      lastModified: NOW,
    });
    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).resolves.toMatchObject({ created: true });
    expect(storage.calls.filter((call) => call === 'copy')).toHaveLength(1);
  });
});
