import { randomBytes } from 'node:crypto';

import sharp from 'sharp';

import {
  RasterImageProcessingAbortedError,
  serializeRasterImageProcessing,
} from '@/common/image/raster-image';
import {
  ASSET,
  NOW,
  REQUEST_ID,
  USER,
  deferred,
  otherPngBytes,
  pngBytes,
  seedPreviousAvatar,
  setup,
} from '../../../../../test/support/avatar/avatar-upload.service.spec-support';
import { AvatarUploadImageSanitizer } from './avatar-upload-image-sanitizer';
import { reserveAvatarRasterImageProcessing } from './avatar-upload.policy';

describe('AvatarUploadService private staging', () => {
  it('publishes a copy that a later staging PUT cannot overwrite', async () => {
    const { service, storage, objectKey } = await setup();
    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    const published = storage.finalBytes.get(objectKey);
    if (published === undefined) throw new Error('Avatar was not published');
    storage.staging.set(objectKey, {
      contentType: 'image/png',
      byteSize: 12,
      lastModified: NOW,
    });
    storage.stagingBytes.set(objectKey, await otherPngBytes());
    expect(storage.finalBytes.get(objectKey)).toBe(published);
    expect(await sharp(published).metadata()).toMatchObject({
      width: 2,
      height: 2,
    });
  });

  it('serializes same-asset completions across a replayed PUT', async () => {
    const { service, storage, objectKey } = await setup();
    const describeStarted = deferred();
    const describeGate = deferred();
    storage.describeGate = {
      started: describeStarted.resolve,
      wait: describeGate.promise,
    };
    const copyStarted = deferred();
    const copyGate = deferred();
    storage.copyGate = { started: copyStarted.resolve, wait: copyGate.promise };
    const first = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    await describeStarted.promise;
    const second = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    describeGate.resolve();
    await copyStarted.promise;
    storage.stagingBytes.set(objectKey, await otherPngBytes());
    copyGate.resolve();
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { created: true },
      { created: false },
    ]);
    const published = storage.finalBytes.get(objectKey);
    if (published === undefined) throw new Error('Avatar was not published');
    expect(await sharp(published).metadata()).toMatchObject({
      width: 2,
      height: 2,
    });
    expect(storage.calls.filter((call) => call === 'copy')).toHaveLength(1);
    expect(
      storage.calls.filter((call) => call === 'read-staging'),
    ).toHaveLength(1);
  });

  it('coalesces completion while publication is in progress', async () => {
    const { service, storage, repository } = await setup();
    const copyStarted = deferred();
    const copyGate = deferred();
    storage.copyGate = { started: copyStarted.resolve, wait: copyGate.promise };
    const first = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    await copyStarted.promise;

    const second = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });

    copyGate.resolve();
    await expect(first).resolves.toMatchObject({ created: true });
    await expect(second).resolves.toMatchObject({ created: false });
    expect(
      storage.calls.filter((call) => call === 'read-staging'),
    ).toHaveLength(1);
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
  });

  it('publishes bytes stripped of EXIF, ICC, and XMP metadata', async () => {
    const { service, storage, objectKey } = await setup();
    const withMetadata = await sharp(await pngBytes())
      .withExif({
        IFD0: { Make: 'private-camera', Model: 'private-model' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '10/1 0/1 0/1' },
      })
      .withIccProfile('srgb')
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>')
      .jpeg()
      .toBuffer();
    storage.staging.set(objectKey, {
      contentType: 'image/jpeg',
      byteSize: withMetadata.byteLength,
      lastModified: NOW,
    });
    storage.stagingBytes.set(objectKey, withMetadata);
    expect((await sharp(withMetadata).metadata()).exif).toBeDefined();

    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });

    const published = storage.finalBytes.get(objectKey);
    expect(published).toBeDefined();
    if (published === undefined) throw new Error('Avatar was not published');
    const metadata = await sharp(published).metadata();
    expect(metadata.format).toBe('jpeg');
    expect(metadata.exif).toBeUndefined();
    expect(metadata.icc).toBeUndefined();
    expect(metadata.xmp).toBeUndefined();
    expect(published.byteLength).not.toBe(withMetadata.byteLength);
  });

  it('rejects a re-encoded image that grows beyond the size limit', async () => {
    const { service, storage, objectKey } = await setup();
    const raw = randomBytes(1300 * 1300);
    const compressed = await sharp(raw, {
      raw: { width: 1300, height: 1300, channels: 1 },
    })
      .png({ palette: true, colours: 256, compressionLevel: 9 })
      .toBuffer();
    expect(compressed.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    const reencoded = await sharp(compressed).png().toBuffer();
    expect(reencoded.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    storage.staging.set(objectKey, {
      contentType: 'image/png',
      byteSize: compressed.byteLength,
      lastModified: NOW,
    });
    storage.stagingBytes.set(objectKey, compressed);

    await expect(
      service.completeUpload({
        userId: USER,
        assetId: ASSET,
        requestId: REQUEST_ID,
      }),
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message:
        'Avatar image is too large after processing; use a smaller image',
    });
  });

  it('skips queued decoding when the completion is aborted', async () => {
    const { service, storage } = await setup();
    let release = (): void => undefined;
    let started = (): void => undefined;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blockerAdmission = reserveAvatarRasterImageProcessing();
    const blocker = serializeRasterImageProcessing(
      blockerAdmission,
      new AbortController().signal,
      async () => {
        started();
        await gate;
      },
    );
    await ready;
    let stagingRead = (): void => undefined;
    const readStarted = new Promise<void>((resolve) => {
      stagingRead = resolve;
    });
    storage.readStarted = stagingRead;
    const controller = new AbortController();
    const completion = service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
      signal: controller.signal,
    });
    await readStarted;
    controller.abort();
    await expect(completion).rejects.toMatchObject({
      code: 'AVATAR_STORAGE_UNAVAILABLE',
    });
    release();
    await blocker;
    blockerAdmission.release();
    expect(storage.calls).not.toContain('copy');
  });

  it('keeps shared sanitization alive when only its first waiter aborts', async () => {
    const { storage, objectKey } = await setup();
    let releaseBlocker = (): void => undefined;
    let markBlockerStarted = (): void => undefined;
    const blockerStarted = new Promise<void>((resolve) => {
      markBlockerStarted = resolve;
    });
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const blockerAdmission = reserveAvatarRasterImageProcessing();
    const blocker = serializeRasterImageProcessing(
      blockerAdmission,
      new AbortController().signal,
      async () => {
        markBlockerStarted();
        await blockerGate;
      },
    );
    await blockerStarted;
    let markReadStarted = (): void => undefined;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    storage.readStarted = markReadStarted;
    const sanitizer = new AvatarUploadImageSanitizer(
      storage,
      async (stored) => ({
        contentType: 'image/png',
        byteSize: stored.byteSize ?? 1,
      }),
      async () => undefined,
      () => NOW,
    );
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = sanitizer.sanitizeOnce(USER, ASSET, firstController.signal);
    await readStarted;
    const second = sanitizer.sanitizeOnce(USER, ASSET, secondController.signal);

    firstController.abort();
    await expect(first).rejects.toBeInstanceOf(
      RasterImageProcessingAbortedError,
    );
    releaseBlocker();
    await blocker;
    blockerAdmission.release();
    const sanitized = await second;
    expect(sanitized.objectKey).toBe(objectKey);
    expect(sanitized.bytes.byteLength).toBeGreaterThan(0);
    sanitized.release();
  });

  it('checks staging before copy and checks the copied final object before recording', async () => {
    const { service, storage, repository } = await setup();
    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });
    // Verify staging was checked, copy ran, and final was checked — all three
    // must have happened for a record to be written.
    expect(storage.calls).toContain('check-staging');
    expect(storage.calls).toContain('copy');
    expect(storage.calls).toContain('check-final');
    expect(repository.avatars.get(USER)?.assetId).toBe(ASSET);
  });

  it('uses the completion signal for publication and staging cleanup', async () => {
    const { service, storage, repository } = await setup();
    seedPreviousAvatar(repository, storage);

    await service.completeUpload({
      userId: USER,
      assetId: ASSET,
      requestId: REQUEST_ID,
    });

    // Final-object cleanup follows the committed row change.
    expect(storage.calls).toContain('check-staging');
    expect(storage.calls).toContain('copy');
    expect(storage.calls).toContain('check-final');
    expect(storage.calls).toContain('delete-final');
    expect(storage.calls).toContain('delete-staging');
    expect(storage.signals).toHaveLength(6);
    const processingSignal = storage.signals.find(
      ({ operation }) => operation === 'check-staging',
    )?.signal;
    expect(processingSignal).toBeInstanceOf(AbortSignal);
    const requestSignal = storage.signals.find(
      ({ operation }) => operation === 'copy',
    )?.signal;
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(processingSignal).not.toBe(requestSignal);
    expect(
      storage.signals.find(({ operation }) => operation === 'delete-final')
        ?.signal,
    ).toBeUndefined();
    expect(
      storage.signals.find(({ operation }) => operation === 'delete-staging')
        ?.signal,
    ).toBe(requestSignal);
  });
});
