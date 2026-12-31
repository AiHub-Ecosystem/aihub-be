import type {
  CreateRefreshSessionInput,
  RefreshSessionRepositoryPort,
  RefreshTokenRecord,
  RefreshTokenRotationResult,
  RotateRefreshTokenInput,
} from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { REFRESH_TOKEN_REPLAY_GRACE_MS } from '@/modules/auth/web-sessions/application/refresh/refresh-token-rotation-policy';
import type { InMemoryAuthState } from './in-memory-auth.state';
import { admitsInMemorySession } from './in-memory-session-admission';

export class InMemoryRefreshSessionAdapter
  implements RefreshSessionRepositoryPort
{
  /** Fails the next durable session write, as a database outage would. */
  failCreateRefreshSession = false;
  /** Fails the next durable lookup, as an unreachable store would. */
  failFindRefreshToken = false;

  constructor(private readonly state: InMemoryAuthState) {}

  async createRefreshSession(
    input: CreateRefreshSessionInput,
  ): Promise<boolean> {
    if (this.failCreateRefreshSession) {
      throw new Error('durable store unavailable');
    }
    if (!admitsInMemorySession(this.state, input)) {
      return false;
    }
    this.state.refreshTokens.set(input.token.hash, {
      tokenId: input.token.id,
      familyId: input.token.familyId,
      userId: input.userId,
      expiresAt: input.token.expiresAt,
      usedAt: undefined,
      revokedAt: undefined,
    });
    return true;
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RefreshTokenRecord | undefined> {
    if (this.failFindRefreshToken) {
      throw new Error('durable store unavailable');
    }
    return this.state.refreshTokens.get(tokenHash);
  }

  async rotateRefreshToken(
    input: RotateRefreshTokenInput,
  ): Promise<RefreshTokenRotationResult> {
    const current = this.state.refreshTokens.get(input.tokenHash);
    if (current === undefined) {
      return { kind: 'invalid', reason: 'missing' };
    }
    if (this.state.accounts.get(current.userId)?.status !== 'active') {
      return { kind: 'invalid', reason: 'inactive' };
    }
    if (current.revokedAt !== undefined) {
      this.revokeFamily(current.familyId, input.now);
      return { kind: 'invalid', reason: 'revoked' };
    }
    if (current.usedAt !== undefined) {
      if (!this.graceEligible(current, input.now)) {
        this.revokeFamily(current.familyId, input.now);
        return { kind: 'invalid', reason: 'used' };
      }
      // The successor from the lost response may still be in flight; revoke
      // it before storing the retry's successor so the family keeps one head.
      for (const [hash, session] of this.state.refreshTokens) {
        if (
          session.familyId === current.familyId &&
          session.usedAt === undefined &&
          session.revokedAt === undefined
        ) {
          this.state.refreshTokens.set(hash, {
            ...session,
            revokedAt: input.now,
          });
        }
      }
      this.storeSuccessor(input, current.userId);
      return { kind: 'grace_rotated', userId: current.userId };
    }
    if (current.expiresAt.getTime() <= input.now.getTime()) {
      return { kind: 'invalid', reason: 'expired' };
    }

    this.state.refreshTokens.set(input.tokenHash, {
      ...current,
      usedAt: input.now,
    });
    this.storeSuccessor(input, current.userId);
    return { kind: 'rotated', userId: current.userId };
  }

  private storeSuccessor(input: RotateRefreshTokenInput, userId: string): void {
    this.state.refreshTokens.set(input.successor.hash, {
      tokenId: input.successor.id,
      familyId: input.successor.familyId,
      userId,
      expiresAt: input.successor.expiresAt,
      usedAt: undefined,
      revokedAt: undefined,
    });
  }

  /** Whether this used token is the family's most recent one, inside the
   * replay grace window and not expired. */
  private graceEligible(current: RefreshTokenRecord, now: Date): boolean {
    const usedAt = current.usedAt?.getTime();
    if (usedAt === undefined) {
      return false;
    }
    if (current.expiresAt.getTime() <= now.getTime()) {
      return false;
    }
    const elapsed = now.getTime() - usedAt;
    if (elapsed < 0 || elapsed > REFRESH_TOKEN_REPLAY_GRACE_MS) {
      return false;
    }
    for (const session of this.state.refreshTokens.values()) {
      if (
        session.familyId === current.familyId &&
        session.usedAt !== undefined &&
        session.usedAt.getTime() > usedAt
      ) {
        return false;
      }
    }
    return true;
  }

  async revokeRefreshFamilyByTokenHash(input: {
    readonly tokenHash: string;
    readonly now: Date;
  }): Promise<void> {
    const current = this.state.refreshTokens.get(input.tokenHash);
    if (current === undefined) {
      return;
    }
    this.revokeFamily(current.familyId, input.now);
  }

  private revokeFamily(familyId: string, now: Date): void {
    for (const [hash, session] of this.state.refreshTokens) {
      if (session.familyId === familyId && session.revokedAt === undefined) {
        this.state.refreshTokens.set(hash, { ...session, revokedAt: now });
      }
    }
  }
}
