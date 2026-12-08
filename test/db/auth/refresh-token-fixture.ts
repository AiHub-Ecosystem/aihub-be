import { createHash, randomBytes } from 'node:crypto';

import { ulid } from 'ulid';

import type { IssuedRefreshToken } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';

/** A fresh Refresh Token, raw and hashed, in `familyId` or a new family. */
export function issueRefreshToken(
  expiresAt: Date,
  familyId = `rfs_${ulid()}`,
): IssuedRefreshToken {
  const raw = randomBytes(32).toString('base64url');
  return {
    id: `rft_${ulid()}`,
    familyId,
    raw,
    hash: createHash('sha256').update(raw, 'utf8').digest('hex'),
    expiresAt,
  };
}
