import sharp from 'sharp';

import type {
  AvatarStoragePort,
  ListedAvatarObject,
  StagedAvatarObject,
  StoredAvatarObject,
} from '@/modules/avatar/application/avatar-storage.port';
import { AvatarUploadService } from '@/modules/avatar/application/upload/avatar-upload.service';
import { InMemoryAvatarRepository } from '@/modules/avatar/testing/in-memory-avatar.repository';

export const USER = 'usr_01J00000000000000000000000';
export const ASSET = 'ava_01J00000000000000000000001';
export const REQUEST_ID = 'req_01J00000000000000000000000';
export const NOW = new Date('2026-10-02T10:00:00.000Z');

export function deferred() {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let cachedPng: Uint8Array | undefined;

export async function pngBytes(): Promise<Uint8Array> {
  cachedPng ??= await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 1, g: 2, b: 3 },
    },
  })
    .png()
    .toBuffer();
  return cachedPng;
}

/** A different image, so a swapped staging PUT is visible in the bytes. */
export async function otherPngBytes(): Promise<Uint8Array> {
  return sharp({
    create: {
      width: 4,
      height: 4,
      channels: 3,
      background: { r: 200, g: 100, b: 50 },
    },
  })
    .png()
    .toBuffer();
}

export class FakeStorage implements AvatarStoragePort {
  readonly staging = new Map<string, StoredAvatarObject>();
  readonly final = new Map<string, StoredAvatarObject>();
  readonly stagingBytes = new Map<string, Uint8Array>();
  readonly finalBytes = new Map<string, Uint8Array>();
  readonly calls: string[] = [];
  readonly signals: {
    readonly operation: string;
    readonly signal: AbortSignal | undefined;
  }[] = [];
  failFinalCheck = false;
  failFinalDelete = false;
  failStagingDelete = false;
  readStarted: (() => void) | undefined;
  describeGate:
    | { readonly started: () => void; readonly wait: Promise<void> }
    | undefined;
  copyGate:
    | { readonly started: () => void; readonly wait: Promise<void> }
    | undefined;

  async createUploadUrl() {
    // A real grant lives five minutes; an already-expired one holds no slot.
    return { url: 'private', expiresAt: new Date(NOW.getTime() + 5 * 60_000) };
  }
  publicUrl(key: string) {
    return `https://public.invalid/${key}`;
  }
  async describeStagingObject(key: string, signal?: AbortSignal) {
    this.calls.push('check-staging');
    this.signals.push({ operation: 'check-staging', signal });
    this.describeGate?.started();
    await this.describeGate?.wait;
    return this.staging.get(key);
  }
  async describeFinalObject(key: string, signal?: AbortSignal) {
    this.calls.push('check-final');
    this.signals.push({ operation: 'check-final', signal });
    if (this.failFinalCheck) return undefined;
    return this.final.get(key);
  }
  async readStagingObject(
    objectKey: string,
    _etag: string | undefined,
    signal?: AbortSignal,
  ): Promise<StagedAvatarObject | undefined> {
    this.calls.push('read-staging');
    this.signals.push({ operation: 'read-staging', signal });
    this.readStarted?.();
    const object = this.staging.get(objectKey);
    const bytes = this.stagingBytes.get(objectKey);
    return object === undefined || bytes === undefined
      ? undefined
      : { contentType: object.contentType, bytes };
  }
  async putFinalObject(input: {
    readonly objectKey: string;
    readonly contentType: 'image/png' | 'image/jpeg' | 'image/webp';
    readonly bytes: Uint8Array;
    readonly signal?: AbortSignal;
  }) {
    this.calls.push('copy');
    this.signals.push({ operation: 'copy', signal: input.signal });
    this.final.set(input.objectKey, {
      contentType: input.contentType,
      byteSize: input.bytes.byteLength,
      lastModified: NOW,
    });
    this.finalBytes.set(input.objectKey, input.bytes);
    this.copyGate?.started();
    await this.copyGate?.wait;
  }
  async deleteObject(key: string, signal?: AbortSignal) {
    this.calls.push('delete-final');
    this.signals.push({ operation: 'delete-final', signal });
    if (this.failFinalDelete) throw new Error('delete failed');
    this.final.delete(key);
    this.finalBytes.delete(key);
  }
  async deleteStagingObject(key: string, signal?: AbortSignal) {
    this.calls.push('delete-staging');
    this.signals.push({ operation: 'delete-staging', signal });
    if (this.failStagingDelete) throw new Error('delete failed');
    this.staging.delete(key);
    this.stagingBytes.delete(key);
  }
  async *listObjects(_prefix: string): AsyncIterable<ListedAvatarObject> {}
  async *listStagingObjects(
    _prefix: string,
  ): AsyncIterable<ListedAvatarObject> {}
}

export async function setup() {
  const repository = new InMemoryAvatarRepository();
  const storage = new FakeStorage();
  // Distinct per call: each grant is its own object and its own slot.
  let minted = 0;
  const service = new AvatarUploadService(
    repository,
    storage,
    () => {
      minted += 1;
      return minted === 1
        ? ASSET
        : `ava_01J000000000000000000000${String(minted).padStart(2, '0')}`;
    },
    () => NOW,
  );
  const objectKey = `users/${USER}/avatar/${ASSET}/original`;
  storage.staging.set(objectKey, {
    contentType: 'image/png',
    byteSize: 12,
    lastModified: new Date(NOW.getTime() - 1000),
  });
  storage.stagingBytes.set(objectKey, await pngBytes());
  return { repository, storage, service, objectKey };
}

export function seedPreviousAvatar(
  repository: InMemoryAvatarRepository,
  storage: FakeStorage,
) {
  const avatar = {
    assetId: 'ava_01J00000000000000000000002',
    userId: USER,
    objectKey: `users/${USER}/avatar/ava_01J00000000000000000000002/original`,
    contentType: 'image/png' as const,
    byteSize: 1,
    acceptedAt: NOW,
  };
  repository.avatars.set(USER, avatar);
  storage.final.set(avatar.objectKey, {
    contentType: avatar.contentType,
    byteSize: avatar.byteSize,
    lastModified: NOW,
  });
  return avatar;
}
