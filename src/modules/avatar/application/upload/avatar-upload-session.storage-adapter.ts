import { AppError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { uploadNotFound } from '@/common/errors/upload-errors';
import type { AvatarStoragePort } from '@/modules/avatar/application/avatar-storage.port';
import {
  AVATAR_COMPLETION_WINDOW_MS,
  AVATAR_MAX_BYTES,
  type AvatarContentType,
  isAvatarContentType,
} from '@/modules/avatar/domain/avatar';
import type { UploadSessionStoragePort } from '@/modules/uploads/public';
import { storageUnavailable } from './avatar-upload-session.policy';

function storedTooLarge(): AppError {
  return new AppError({
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Avatar image is larger than 2 MiB',
    retryable: false,
  });
}

export class AvatarCoreStorageAdapter
  implements UploadSessionStoragePort<AvatarContentType, 'production'>
{
  private readonly publishedDescriptors = new Map<
    string,
    | { readonly contentType: AvatarContentType; readonly byteSize: number }
    | undefined
  >();
  /** Keys whose public PUT was sent and has no proven outcome yet. */
  private readonly unresolvedWrites = new Set<string>();

  constructor(
    private readonly storage: AvatarStoragePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  publishedDescriptor(
    publishedKey: string,
  ):
    | { readonly contentType: AvatarContentType; readonly byteSize: number }
    | undefined {
    return this.publishedDescriptors.get(publishedKey);
  }

  hasUnresolvedWrite(publishedKey: string): boolean {
    return this.unresolvedWrites.has(publishedKey);
  }

  takeSettledWrite(publishedKey: string): boolean {
    this.unresolvedWrites.delete(publishedKey);
    return this.publishedDescriptors.delete(publishedKey);
  }

  async createUploadUrl(input: {
    readonly environment: 'production';
    readonly stagingKey: string;
    readonly contentType: AvatarContentType;
    readonly byteSize: number;
  }): Promise<{
    readonly url: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly expiresAt: Date;
  }> {
    const signed = await this.storage.createUploadUrl({
      objectKey: input.stagingKey,
      contentType: input.contentType,
    });
    return { ...signed, fields: {} };
  }

  async inspectObject(
    input: {
      readonly environment: 'production';
      readonly stagingKey: string;
      readonly contentType?: AvatarContentType;
      readonly byteSize: number;
    },
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly contentType: AvatarContentType | undefined;
        readonly byteSize: number | undefined;
        readonly bytes: Uint8Array;
        readonly lastModified?: Date;
        readonly etag?: string;
      }
    | undefined
  > {
    // Storage inspection runs on the completion deadline, not the request
    // signal: a requester disconnect must not abort an in-flight re-encode.
    const processing =
      signal === undefined ? undefined : AbortSignal.any([signal]);
    const described = await this.storage.describeStagingObject(
      input.stagingKey,
      processing,
    );
    if (described === undefined) return undefined;
    const age =
      described.lastModified === undefined
        ? undefined
        : this.now().getTime() - described.lastModified.getTime();
    if (age === undefined || age > AVATAR_COMPLETION_WINDOW_MS) {
      await this.discardStaging(input.stagingKey, signal);
      return undefined;
    }
    const { contentType, byteSize } = described;
    if (byteSize !== undefined && byteSize > AVATAR_MAX_BYTES) {
      await this.discardStaging(input.stagingKey, signal);
      throw storedTooLarge();
    }
    if (
      !isAvatarContentType(contentType) ||
      byteSize === undefined ||
      byteSize < 1
    ) {
      await this.discardStaging(input.stagingKey, signal);
      throw invalidRequest();
    }
    const staged = await this.storage.readStagingObject(
      input.stagingKey,
      described.etag,
      processing,
    );
    if (staged === undefined) {
      await this.discardStaging(input.stagingKey, signal);
      return undefined;
    }
    if (staged.contentType !== contentType) {
      await this.discardStaging(input.stagingKey, signal);
      throw invalidRequest();
    }
    return {
      contentType,
      byteSize,
      bytes: staged.bytes,
      ...(described.lastModified === undefined
        ? {}
        : { lastModified: described.lastModified }),
      ...(described.etag === undefined ? {} : { etag: described.etag }),
    };
  }

  async publishObject(
    input: {
      readonly environment: 'production';
      readonly stagingKey: string;
      readonly publishedKey: string;
      readonly contentType: AvatarContentType;
      readonly bytes: Uint8Array;
      readonly byteSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted === true) {
      this.publishedDescriptors.set(input.publishedKey, undefined);
      throw storageUnavailable();
    }
    this.unresolvedWrites.add(input.publishedKey);
    await this.storage.putFinalObject({
      objectKey: input.publishedKey,
      contentType: input.contentType,
      bytes: input.bytes,
      ...(signal === undefined ? {} : { signal }),
    });
    // A rejected PUT may still finish at the origin after the lock ends.
    this.unresolvedWrites.delete(input.publishedKey);
    this.publishedDescriptors.set(input.publishedKey, undefined);
    const published = await this.storage.describeFinalObject(
      input.publishedKey,
      signal,
    );
    if (
      published === undefined ||
      !isAvatarContentType(published.contentType) ||
      published.byteSize === undefined ||
      published.byteSize < 1 ||
      published.byteSize > AVATAR_MAX_BYTES
    ) {
      await this.storage
        .deleteObject(input.publishedKey)
        .catch(() => undefined);
      await this.discardStaging(input.stagingKey, signal);
      if (published === undefined) {
        throw uploadNotFound('NOT_FOUND', 'Avatar upload was not found');
      }
      if (
        published.byteSize !== undefined &&
        published.byteSize > AVATAR_MAX_BYTES
      ) {
        throw storedTooLarge();
      }
      throw invalidRequest();
    }
    this.publishedDescriptors.set(input.publishedKey, {
      contentType: published.contentType,
      byteSize: published.byteSize,
    });
  }

  private async discardStaging(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.storage
      .deleteStagingObject(objectKey, signal)
      .catch(() => undefined);
  }

  publicUrl(input: {
    readonly environment: 'production';
    readonly publishedKey: string;
  }): string {
    return this.storage.publicUrl(input.publishedKey);
  }

  async deleteStagingObject(
    input: {
      readonly environment: 'production';
      readonly stagingKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.storage.deleteStagingObject(input.stagingKey, signal);
  }

  async deletePublishedObject(
    input: {
      readonly environment: 'production';
      readonly publishedKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.storage.deleteObject(input.publishedKey, signal);
  }
}
