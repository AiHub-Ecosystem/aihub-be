import { writeSync } from 'node:fs';
import process from 'node:process';

import sharp from 'sharp';

import { AppError } from '@/common/errors/app-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type {
  AvatarAuditEvent,
  AvatarRepositoryPort,
  RecordAvatarResult,
} from '@/modules/avatar/application/avatar-repository.port';
import type {
  AvatarStoragePort,
  ListedAvatarObject,
  StagedAvatarObject,
  StoredAvatarObject,
} from '@/modules/avatar/application/avatar-storage.port';
import type { Avatar } from '@/modules/avatar/domain/avatar';
import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import { AvatarUploadService } from '@/modules/avatar/application/upload/avatar-upload.service';
import { InMemoryAvatarRepository } from '@/modules/avatar/testing/in-memory-avatar.repository';

const USER = 'usr_01J00000000000000000000000';
const ASSET = 'ava_01J00000000000000000000001';
const REQUEST_ID = 'req_01J00000000000000000000000';
const NOW = new Date('2026-10-02T10:00:00.000Z');
const OBJECT_KEY = avatarObjectKey(USER, ASSET);

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  started: Promise<void>;
  signalStarted: () => void;
} {
  let resolve = (): void => undefined;
  let signalStarted = (): void => undefined;
  const started = new Promise<void>((resolveStarted) => {
    signalStarted = resolveStarted;
  });
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve, started, signalStarted };
}

async function eventLoopTurn(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * One-shot failing publication transaction: the returned promise rejects
 * when `failPublication` fires, and the operation it wraps can no longer
 * commit, as a rolled-back transaction.
 */
class PublicationFailingRepository extends InMemoryAvatarRepository {
  private failNextTransaction = false;
  private transactionError: AppError | undefined;
  private rejectTransaction: ((error: unknown) => void) | undefined;

  armFailure(): void {
    this.failNextTransaction = true;
  }

  failPublication(error: AppError): void {
    this.transactionError = error;
    this.rejectTransaction?.(error);
  }

  override async withUserLock<T>(
    userId: string,
    operation: (repository: AvatarRepositoryPort) => Promise<T>,
  ): Promise<T> {
    this.transactionError = undefined;
    if (!this.failNextTransaction) {
      return super.withUserLock(userId, operation);
    }
    this.failNextTransaction = false;
    const failure = new Promise<never>((_resolve, reject) => {
      this.rejectTransaction = reject;
    });
    return Promise.race([operation(this), failure]);
  }

  override async record(
    avatar: Avatar,
    audit: AvatarAuditEvent,
  ): Promise<RecordAvatarResult> {
    if (this.transactionError !== undefined) throw this.transactionError;
    return super.record(avatar, audit);
  }

  override async replace(
    previousAssetId: string,
    avatar: Avatar,
    audit: AvatarAuditEvent,
  ): Promise<boolean> {
    if (this.transactionError !== undefined) throw this.transactionError;
    return super.replace(previousAssetId, avatar, audit);
  }
}

class FakeStorage implements AvatarStoragePort {
  readonly staging = new Map<string, StoredAvatarObject>();
  readonly final = new Map<string, StoredAvatarObject>();
  readonly stagingBytes = new Map<string, Uint8Array>();
  failFinalCheck = false;
  private readonly publishGate = deferred();

  signalPublishStarted = (): void => undefined;

  holdPublish(): void {
    this.signalPublishStarted = this.publishGate.signalStarted;
  }

  waitForPublish(): Promise<void> {
    return this.publishGate.started;
  }

  releasePublish(): void {
    this.publishGate.resolve();
  }

  async createUploadUrl() {
    return { url: 'private', expiresAt: new Date(NOW.getTime() + 5 * 60_000) };
  }

  publicUrl(key: string) {
    return `https://public.invalid/${key}`;
  }

  async describeStagingObject(key: string, _signal?: AbortSignal) {
    return this.staging.get(key);
  }

  async describeFinalObject(key: string, _signal?: AbortSignal) {
    if (this.failFinalCheck) return undefined;
    return this.final.get(key);
  }

  async readStagingObject(
    objectKey: string,
    _etag: string | undefined,
    _signal?: AbortSignal,
  ): Promise<StagedAvatarObject | undefined> {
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
    this.final.set(input.objectKey, {
      contentType: input.contentType,
      byteSize: input.bytes.byteLength,
      lastModified: NOW,
    });
    this.signalPublishStarted();
    await this.publishGate.promise;
  }

  async deleteObject(key: string, _signal?: AbortSignal) {
    this.final.delete(key);
  }

  async deleteStagingObject(key: string, _signal?: AbortSignal) {
    this.staging.delete(key);
    this.stagingBytes.delete(key);
  }

  async *listObjects(_prefix: string): AsyncIterable<ListedAvatarObject> {}

  async *listStagingObjects(
    _prefix: string,
  ): AsyncIterable<ListedAvatarObject> {}
}

interface ScenarioResult {
  readonly name: string;
  readonly errorCode: string;
  readonly pendingAfterTransactionFailure: boolean;
  readonly avatarsAfterFailure: number;
  readonly auditsAfterFailure: number;
  readonly pendingWriteAfterFailure: boolean;
  readonly retryCreated: boolean;
  readonly retryAssetId: string;
  readonly auditsAfterRetry: number;
}

async function runScenario(
  name: 'storage-success' | 'storage-failure',
): Promise<ScenarioResult> {
  const repository = new PublicationFailingRepository();
  const storage = new FakeStorage();
  const service = new AvatarUploadService(
    repository,
    storage,
    () => ASSET,
    () => NOW,
  );
  const png = await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r: 1, g: 2, b: 3 } },
  })
    .png()
    .toBuffer();
  const seedStaging = () => {
    storage.staging.set(OBJECT_KEY, {
      contentType: 'image/png',
      byteSize: png.byteLength,
      lastModified: new Date(NOW.getTime() - 1000),
    });
    storage.stagingBytes.set(OBJECT_KEY, png);
  };
  seedStaging();

  storage.holdPublish();
  repository.armFailure();
  const transactionError = databaseUnavailableError(
    new Error('Unable to start a transaction in the given time'),
    'Avatar store is unavailable',
  );
  const completion = service.completeUpload({
    userId: USER,
    assetId: ASSET,
    requestId: REQUEST_ID,
  });
  let settled = false;
  const outcome = completion.then(
    (value) => {
      settled = true;
      return { ok: true as const, value };
    },
    (error: unknown) => {
      settled = true;
      return { ok: false as const, error };
    },
  );

  await storage.waitForPublish();
  repository.failPublication(transactionError);
  await eventLoopTurn();
  await eventLoopTurn();
  const pendingAfterTransactionFailure = !settled;
  check(
    pendingAfterTransactionFailure,
    `${name}: completion settled before storage finished`,
  );

  if (name === 'storage-failure') storage.failFinalCheck = true;
  storage.releasePublish();

  const result = await outcome;
  if (result.ok) throw new Error(`${name}: completion unexpectedly succeeded`);
  check(
    result.error === transactionError,
    `${name}: completion did not fail with the original transaction error`,
  );
  const avatarsAfterFailure = repository.avatars.has(USER) ? 1 : 0;
  const auditsAfterFailure = repository.audits.length;
  const pendingWriteAfterFailure = await repository.hasPendingPublicWrite(
    OBJECT_KEY,
  );
  check(avatarsAfterFailure === 0, `${name}: Avatar was committed`);
  check(auditsAfterFailure === 0, `${name}: audit was committed`);
  check(
    !pendingWriteAfterFailure,
    `${name}: publication reservation was not settled`,
  );

  // The failed publication discarded staged bytes; the retry re-stages
  // the same asset, as a client retrying the upload would.
  if (name === 'storage-failure') seedStaging();
  storage.failFinalCheck = false;
  const retry = await service.completeUpload({
    userId: USER,
    assetId: ASSET,
    requestId: REQUEST_ID,
  });
  check(retry.created === true, `${name}: retry was not a fresh commit`);
  check(
    repository.avatars.get(USER)?.assetId === ASSET,
    `${name}: retry did not record the Avatar`,
  );

  return {
    name,
    errorCode: transactionError.code,
    pendingAfterTransactionFailure,
    avatarsAfterFailure,
    auditsAfterFailure,
    pendingWriteAfterFailure,
    retryCreated: retry.created,
    retryAssetId: retry.avatar.assetId,
    auditsAfterRetry: repository.audits.length,
  };
}

let completed = false;
process.on('exit', () => {
  if (!completed) {
    process.exitCode = 1;
    writeSync(2, 'AVATAR_PUBLICATION_GATE_EARLY_EXIT\n');
  }
});

async function main(): Promise<void> {
  const scenarios = [
    await runScenario('storage-success'),
    await runScenario('storage-failure'),
  ];
  completed = true;
  process.stdout.write(
    `AVATAR_PUBLICATION_GATE_RESULT ${JSON.stringify({ ok: true, scenarios })}\n`,
  );
}

main().catch((error: unknown) => {
  writeSync(
    2,
    `AVATAR_PUBLICATION_GATE_FAIL ${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 1;
});
