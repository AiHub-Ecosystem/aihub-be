import {
  ASSET_ID,
  completeAfterTransientFailure,
  deferred,
  openUpload,
  setup,
  stored,
} from '../../../../../test/support/speaking/speaking-audio-upload.service.spec-support';

describe('SpeakingAudioUploadService staging completion', () => {
  it('publishes only the accepted copy when the still-live staging URL is reused', async () => {
    const h = setup();
    const { grant, stagingKey } = await openUpload(h);
    expect(grant.objectKey).toBe(h.intent.objectKey);
    expect(h.storage.signed).toEqual([stagingKey]);
    h.storage.objects.set(stagingKey, stored());

    const published = await h.service.completeUpload({
      context: h.context,
      assetId: ASSET_ID,
    });
    h.storage.objects.set(stagingKey, stored('replacement bytes'));

    expect(published.asset.objectKey).toContain('/publication/pub_');
    expect(published.asset.objectKey).not.toBe(h.intent.objectKey);
    expect(h.storage.objects.get(published.asset.objectKey)?.bytes).toBe(
      'accepted bytes',
    );
    expect(h.repository.asset?.objectKey).toBe(published.asset.objectKey);
    expect(h.storage.events).toEqual(['describe', 'copy', 'describe']);
  });

  it('serializes concurrent completion across a staging re-PUT', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    const copyStarted = deferred();
    const allowCopy = deferred();
    const assetRecorded = deferred();
    const allowCommit = deferred();
    h.storage.copyStarted = () => copyStarted.resolve();
    h.storage.beforeCopyComplete = () => allowCopy.promise;
    h.repository.afterAssetRecorded = async () => {
      assetRecorded.resolve();
      await allowCommit.promise;
    };
    h.storage.objects.set(stagingKey, stored());

    const firstCompletion = h.service.completeUpload({
      context: h.context,
      assetId: ASSET_ID,
    });
    await copyStarted.promise;
    const secondCompletion = h.service.completeUpload({
      context: h.context,
      assetId: ASSET_ID,
    });
    allowCopy.resolve();
    await assetRecorded.promise;
    h.storage.objects.set(stagingKey, stored('replacement bytes'));
    allowCommit.resolve();

    const [first, second] = await Promise.all([
      firstCompletion,
      secondCompletion,
    ]);
    expect(h.storage.copyCount).toBe(1);
    expect(first.asset.objectKey).toContain('/publication/pub_');
    expect(h.storage.objects.get(first.asset.objectKey)?.bytes).toBe(
      'accepted bytes',
    );
    expect(second).toEqual({ asset: first.asset, created: false });
    expect(h.repository.asset).toEqual(first.asset);
  });

  it('checks the final copy after copying and deletes both keys on final refusal', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    h.storage.objects.set(stagingKey, stored());
    h.storage.corruptFinal = true;

    await expect(
      h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    expect(h.storage.events).toEqual(['describe', 'copy', 'describe']);
    expect(h.storage.deleted).toEqual([h.intent.objectKey, stagingKey]);
    expect(h.repository.rejectedCount).toBe(1);
    expect(h.repository.intent).toBeUndefined();
    expect(h.repository.asset).toBeUndefined();
  });

  it('uses one deadline signal for every storage call inside completion', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    h.storage.objects.set(stagingKey, stored());

    await h.service.completeUpload({ context: h.context, assetId: ASSET_ID });

    const [deadlineSignal] = h.storage.operationSignals;
    expect(h.storage.operationSignals).toEqual([
      deadlineSignal,
      deadlineSignal,
      deadlineSignal,
    ]);
    expect(deadlineSignal).toBeDefined();
    expect(deadlineSignal).not.toBe(h.context.signal);
  });

  it('does not copy after the completion deadline has aborted', async () => {
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());
    try {
      const h = setup();
      const { stagingKey } = await openUpload(h);
      h.storage.objects.set(stagingKey, stored());

      await expect(
        h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
      ).rejects.toMatchObject({
        code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      });
      expect(h.storage.operationSignals).toHaveLength(1);
      expect(h.storage.operationSignals[0]?.aborted).toBe(true);
      expect(h.storage.copyCount).toBe(0);
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not copy when the early staging check refuses the object', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    h.storage.objects.set(stagingKey, { ...stored(), byteSize: 1_023 });

    await expect(
      h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    expect(h.storage.events).toEqual(['describe']);
    expect(h.storage.deleted).toEqual([h.intent.objectKey, stagingKey]);
    expect(h.repository.intent).toBeUndefined();
  });

  it('keeps the intent open and retryable when the copy fails transiently', async () => {
    const h = setup();
    await completeAfterTransientFailure(
      h,
      () => {
        h.storage.failCopy = true;
      },
      () => {
        h.storage.failCopy = false;
      },
    );
    expect(h.repository.asset?.assetId).toBe(ASSET_ID);
  });

  it('keeps the intent open and retryable when the final check fails transiently after a successful copy', async () => {
    const h = setup();
    let abandonedKey: string | undefined;
    await completeAfterTransientFailure(
      h,
      () => {
        h.storage.failFinalDescribe = true;
      },
      () => {
        h.storage.failFinalDescribe = false;
      },
      () => {
        abandonedKey = [...h.storage.objects.keys()].find((key) =>
          key.includes('/publication/pub_'),
        );
        expect(abandonedKey).toBeDefined();
        expect(abandonedKey).not.toBe(h.intent.objectKey);
      },
    );
    expect(h.repository.asset?.objectKey).toBeDefined();
    expect(h.repository.asset?.objectKey).not.toBe(abandonedKey);
  });

  it('retries a copy after a crash before the asset row and remains idempotent', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    h.storage.objects.set(stagingKey, stored());
    h.repository.failCompletionOnce = true;

    await expect(
      h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
    ).rejects.toThrow('simulated crash after copy');
    await expect(
      h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
    ).resolves.toMatchObject({ created: true });
    await expect(
      h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
    ).resolves.toMatchObject({ created: false });

    const reservationKeys = [...h.storage.objects.keys()].filter((key) =>
      key.includes('/publication/pub_'),
    );
    expect(h.storage.events.filter((event) => event === 'copy')).toHaveLength(
      2,
    );
    expect(new Set(reservationKeys).size).toBe(2);
    const asset = h.repository.asset;
    if (asset === undefined) throw new Error('expected a recorded Audio asset');
    expect(asset.objectKey).toContain('/publication/pub_');
    expect(asset.objectKey).not.toBe(h.intent.objectKey);
    expect(h.storage.objects.get(asset.objectKey)?.bytes).toBe(
      'accepted bytes',
    );
  });

  it('keeps completion successful when staging deletion fails after the asset row', async () => {
    const h = setup();
    const { stagingKey } = await openUpload(h);
    h.storage.objects.set(stagingKey, stored());
    h.storage.failStageDelete = true;

    const published = await h.service.completeUpload({
      context: h.context,
      assetId: ASSET_ID,
    });
    expect(published.created).toBe(true);
    expect(h.repository.asset).toBeDefined();
    expect(published.asset.objectKey).toContain('/publication/pub_');
    expect(h.storage.objects.get(published.asset.objectKey)?.bytes).toBe(
      'accepted bytes',
    );
  });
});
