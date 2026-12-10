import {
  ASSET,
  NOW,
  REQUEST_ID,
  USER,
  setup,
} from '../../../../../test/support/avatar/avatar-upload.service.spec-support';
import {
  AVATAR_OPEN_UPLOAD_MAX,
  AVATAR_UPLOAD_ISSUANCE_MAX,
} from './avatar-upload.policy';

describe('AvatarUploadService upload grants (#374)', () => {
  const upload = { contentType: 'image/png', byteSize: 12 } as const;

  it('records an open grant for the account so outstanding URLs are countable', async () => {
    const { service, repository } = await setup();

    const granted = await service.requestUpload({ userId: USER, ...upload });

    expect(repository.openUploads(USER, NOW)).toEqual([
      expect.objectContaining({
        assetId: granted.assetId,
        objectKey: `users/${USER}/avatar/${granted.assetId}/original`,
        expiresAt: granted.expiresAt,
      }),
    ]);
  });

  it('refuses a further URL while the account holds the maximum open ones', async () => {
    const { service, repository } = await setup();
    for (let held = 0; held < AVATAR_OPEN_UPLOAD_MAX; held += 1) {
      await service.requestUpload({ userId: USER, ...upload });
    }

    await expect(
      service.requestUpload({ userId: USER, ...upload }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    expect(repository.openUploads(USER, NOW)).toHaveLength(
      AVATAR_OPEN_UPLOAD_MAX,
    );
  });

  it('frees the slot once the grant is consumed by a completion', async () => {
    const { service, repository, storage, objectKey } = await setup();
    await service.requestUpload({ userId: USER, ...upload });
    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });

    expect(storage.final.has(objectKey)).toBe(true);
    expect(repository.openUploads(USER, NOW)).toEqual([]);
    await expect(
      service.requestUpload({ userId: USER, ...upload }),
    ).resolves.toMatchObject({ contentType: 'image/png' });
  });

  it('drops a grant that has outlived its URL, so an abandoned upload does not hold a slot', async () => {
    const { service, repository } = await setup();
    await service.requestUpload({ userId: USER, ...upload });
    const later = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);

    const [still] = repository.openUploads(USER, later);
    expect(still).toBeUndefined();
  });

  it('caps issuance per account over a rolling window, however many are completed', async () => {
    const { service, repository } = await setup();
    for (let issued = 0; issued < AVATAR_UPLOAD_ISSUANCE_MAX; issued += 1) {
      const granted = await service.requestUpload({ userId: USER, ...upload });
      // Consume the slot each time, so nothing is refused for holding too many.
      await repository.consumeUploadGrant(USER, granted.assetId);
    }
    expect(repository.openUploads(USER, NOW)).toEqual([]);

    await expect(
      service.requestUpload({ userId: USER, ...upload }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('counts per account, so another account is unaffected', async () => {
    const { service, repository } = await setup();
    const other = 'usr_01J00000000000000000000009';
    for (let issued = 0; issued < AVATAR_UPLOAD_ISSUANCE_MAX; issued += 1) {
      const granted = await service.requestUpload({ userId: USER, ...upload });
      await repository.consumeUploadGrant(USER, granted.assetId);
    }

    await expect(
      service.requestUpload({ userId: other, ...upload }),
    ).resolves.toMatchObject({ contentType: 'image/png' });
  });
});
