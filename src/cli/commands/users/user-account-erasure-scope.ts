import process from 'node:process';
import { internalError } from '@/common/errors/app-error';
import { avatarBucketFor } from '@/modules/avatar/public/avatar-bucket';

/**
 * Its own module because the `user:erase` preview needs only this check, and
 * loading the erasure command's repositories and clients takes seconds.
 */
export function userAccountErasureScope(runtimeScope: string): {
  runtime_scope: 'production' | 'sandbox';
  bucket: string;
} {
  if (
    (runtimeScope !== 'production' && runtimeScope !== 'sandbox') ||
    process.env['AIHUB_RUNTIME_DATABASE_SCOPE']?.trim() !== runtimeScope
  ) {
    throw internalError(
      'Account erasure requires a matching explicit runtime scope',
    );
  }
  const bucket = avatarBucketFor(
    runtimeScope,
    process.env['SEAWEEDFS_USER_ASSET_BUCKET'],
  );
  if (bucket === undefined) {
    throw internalError(
      'Account erasure Avatar bucket does not match runtime scope',
    );
  }
  return { runtime_scope: runtimeScope, bucket };
}
