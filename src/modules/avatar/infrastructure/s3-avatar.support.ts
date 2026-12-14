import {
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  type S3Client,
} from '@aws-sdk/client-s3';

import type { ListedAvatarObject } from '@/modules/avatar/application/avatar-storage.port';
import {
  objectStorageSignal,
  objectStorageUnavailable,
} from '@/modules/secrets/public/object-storage';
import { isSafeObjectKey } from '@/modules/uploads/public';

export function validObjectKey(objectKey: string): boolean {
  return objectKey.startsWith('users/') && isSafeObjectKey(objectKey);
}

export async function* listBucketObjects(
  client: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: string,
  startAfter?: string,
  deadline?: AbortSignal,
): AsyncIterable<ListedAvatarObject> {
  let continuationToken: string | undefined;
  const seen = new Set<string>();
  do {
    const signal = deadline ?? objectStorageSignal();
    let page: ListObjectsV2CommandOutput;
    try {
      page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ...(startAfter === undefined ? {} : { StartAfter: startAfter }),
          ...(continuationToken === undefined
            ? {}
            : { ContinuationToken: continuationToken }),
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw objectStorageUnavailable(
        'AVATAR_STORAGE_UNAVAILABLE',
        'Avatar storage is unavailable',
        error,
        signal,
      );
    }
    const next = page.NextContinuationToken;
    if (
      (page.IsTruncated === true
        ? next === undefined || next === '' || seen.has(next)
        : next !== undefined) ||
      (deadline !== undefined && typeof page.IsTruncated !== 'boolean') ||
      (page.Contents ?? []).some(
        (object) => object.Key === undefined || object.Key === '',
      )
    ) {
      throw objectStorageUnavailable(
        'AVATAR_STORAGE_UNAVAILABLE',
        'Avatar storage returned an incomplete listing',
      );
    }
    for (const object of page.Contents ?? []) {
      if (object.Key !== undefined)
        yield { objectKey: object.Key, lastModified: object.LastModified };
    }
    if (next === undefined) return;
    seen.add(next);
    continuationToken = next;
  } while (continuationToken !== undefined);
}
