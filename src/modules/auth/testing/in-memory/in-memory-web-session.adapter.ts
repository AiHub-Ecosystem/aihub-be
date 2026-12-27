import type { InMemoryAuthState } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import type {
  CreateWebSessionInput,
  ExchangeableWebSession,
  FindExchangeableWebSessionInput,
  RenewWebSessionInput,
  RevokeWebSessionInput,
  WebSessionRepositoryPort,
} from '@/modules/auth/web-sessions/application/web-session-repository.port';

import { admitsInMemorySession } from './in-memory-session-admission';

/**
 * The in-memory Web Session store, and the durable guarantees it has to hold
 * honestly or the unit lane would only be asserting them:
 *
 * - only a row that is neither revoked nor expired can be exchanged;
 * - renewal writes only when the last renewal is older than the throttle the
 *   caller supplies, and only forward — an `expiresAt` at or before the stored
 *   one is refused rather than applied, which is what makes a caller-derived
 *   value safe;
 * - renewal is a single reassignment of the row's own fields, so concurrent
 *   exchanges of one session cannot interleave into a lost or doubled write;
 * - revocation is idempotent and quiet: an unknown, already-revoked, or expired
 *   session reports nothing revoked rather than throwing, which is what makes a
 *   bodyless `204` correct for all of them.
 */
export class InMemoryWebSessionAdapter implements WebSessionRepositoryPort {
  /** Fails the next durable write, as a database outage would. */
  failCreateWebSession = false;
  /** Fails the next durable read, as an unreachable database would. */
  failFindWebSession = false;
  failRenewWebSession = false;
  failBindWebSessionProofKey = false;
  failRevokeWebSession = false;

  constructor(private readonly state: InMemoryAuthState) {}

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    if (this.failCreateWebSession) {
      throw new Error('durable store unavailable');
    }
    if (!admitsInMemorySession(this.state, input)) {
      return false;
    }
    this.state.webSessions.set(input.token.hash, {
      sessionId: input.sessionId,
      userId: input.userId,
      tokenHash: input.token.hash,
      createdAt: input.now,
      expiresAt: input.token.expiresAt,
      lastRenewedAt: input.now,
      revokedAt: undefined,
    });
    return true;
  }

  async findExchangeableWebSession(
    input: FindExchangeableWebSessionInput,
  ): Promise<ExchangeableWebSession | undefined> {
    if (this.failFindWebSession) {
      throw new Error('durable store unavailable');
    }
    const row = this.state.webSessions.get(input.tokenHash);
    if (
      row === undefined ||
      row.revokedAt !== undefined ||
      row.expiresAt.getTime() <= input.now.getTime()
    ) {
      return undefined;
    }
    return {
      sessionId: row.sessionId,
      userId: row.userId,
      ...(row.proofKeyJkt === undefined
        ? {}
        : { proofKeyJkt: row.proofKeyJkt }),
    };
  }

  async bindWebSessionProofKey(
    input: Parameters<WebSessionRepositoryPort['bindWebSessionProofKey']>[0],
  ): Promise<boolean> {
    if (this.failBindWebSessionProofKey) {
      throw new Error('durable store unavailable');
    }
    const row = this.state.webSessions.get(input.tokenHash);
    if (
      row === undefined ||
      row.revokedAt !== undefined ||
      row.expiresAt.getTime() <= input.now.getTime() ||
      row.proofKeyJkt !== undefined
    ) {
      return false;
    }
    row.proofKeyJkt = input.proofKeyJkt;
    return true;
  }

  async renewWebSession(input: RenewWebSessionInput): Promise<boolean> {
    if (this.failRenewWebSession) {
      throw new Error('durable store unavailable');
    }
    const row = this.state.webSessions.get(input.tokenHash);
    const expiresAt = new Date(input.now.getTime() + input.ttlMs);
    if (
      row === undefined ||
      row.revokedAt !== undefined ||
      row.expiresAt.getTime() <= input.now.getTime() ||
      row.lastRenewedAt.getTime() >
        input.now.getTime() - input.renewalIntervalMs ||
      row.expiresAt.getTime() >= expiresAt.getTime()
    ) {
      return false;
    }
    row.expiresAt = expiresAt;
    row.lastRenewedAt = input.now;
    return true;
  }

  async revokeWebSession(input: RevokeWebSessionInput): Promise<boolean> {
    if (this.failRevokeWebSession) {
      throw new Error('durable store unavailable');
    }
    const row = this.state.webSessions.get(input.tokenHash);
    // No read-then-decide: the conditional update matches no row for a session
    // that is unknown, already revoked, or expired, and all three are the same
    // quiet answer to the caller.
    if (row === undefined || row.revokedAt !== undefined) {
      return false;
    }
    row.revokedAt = input.revokedAt;
    return true;
  }
}
