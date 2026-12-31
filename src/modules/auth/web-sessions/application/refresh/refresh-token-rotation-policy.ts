import type {
  RefreshTokenFailureReason,
  RefreshTokenRecord,
} from './refresh-session-repository.port';

/**
 * How long the token that was most recently rotated may be presented again to
 * converge a lost response. A lost refresh response (network drop, client
 * crash, proxy timeout) leaves the client holding only the token it already
 * presented, and its retry usually arrives within seconds. Thirty seconds
 * covers that retry after an ordinary timeout while keeping a stolen used
 * token's second chance short; the failure limits already bound repeated
 * attempts. Only the family's most recently used token qualifies, so a replay
 * of any older token is still treated as reuse.
 */
export const REFRESH_TOKEN_REPLAY_GRACE_MS = 30_000;

export type RefreshTokenRotationDecision =
  | { readonly kind: 'ready' }
  | { readonly kind: 'grace' }
  | {
      readonly kind: 'invalid';
      readonly reason: Exclude<RefreshTokenFailureReason, 'missing'>;
      readonly revokeFamily: boolean;
    };

/** Decide rotation after the account and token rows have been locked. */
export function decideRefreshTokenRotation(input: {
  readonly record: RefreshTokenRecord;
  readonly accountStatus: string;
  readonly now: Date;
  /** True when no later token of the family has been used after this one. */
  readonly latestUsed?: boolean;
}): RefreshTokenRotationDecision {
  const { record, accountStatus, now, latestUsed = false } = input;
  if (accountStatus !== 'active') {
    return { kind: 'invalid', reason: 'inactive', revokeFamily: false };
  }
  if (record.revokedAt !== undefined) {
    return { kind: 'invalid', reason: 'revoked', revokeFamily: true };
  }
  if (record.usedAt !== undefined) {
    const withinGrace =
      latestUsed &&
      record.expiresAt.getTime() > now.getTime() &&
      record.usedAt.getTime() <= now.getTime() &&
      now.getTime() - record.usedAt.getTime() <= REFRESH_TOKEN_REPLAY_GRACE_MS;
    if (withinGrace) {
      return { kind: 'grace' };
    }
    return { kind: 'invalid', reason: 'used', revokeFamily: true };
  }
  if (record.expiresAt.getTime() <= now.getTime()) {
    return { kind: 'invalid', reason: 'expired', revokeFamily: false };
  }
  return { kind: 'ready' };
}
