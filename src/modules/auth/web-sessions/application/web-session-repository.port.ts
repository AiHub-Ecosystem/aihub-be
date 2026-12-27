import type { MfaSessionProof } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { IssuedWebSessionToken } from './web-session-token.port';

export interface CreateWebSessionInput {
  readonly sessionId: string;
  readonly userId: string;
  /** The hash Argon2 verified; rechecked while serialized with password reset. */
  readonly expectedPasswordHash: string;
  readonly token: IssuedWebSessionToken;
  readonly now: Date;
  readonly mfaProof?: MfaSessionProof;
}

export interface FindExchangeableWebSessionInput {
  readonly tokenHash: string;
  readonly now: Date;
}

export interface ExchangeableWebSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly proofKeyJkt?: string;
}

export interface BindWebSessionProofKeyInput {
  readonly tokenHash: string;
  readonly proofKeyJkt: string;
  readonly now: Date;
}

export interface RenewWebSessionInput {
  readonly tokenHash: string;
  /**
   * Request-time sample. A durable adapter uses it only to skip a renewal that
   * is not due; it decides the renewal from a clock sampled after locking.
   */
  readonly now: Date;
  readonly ttlMs: number;
  readonly renewalIntervalMs: number;
}

export interface RevokeWebSessionInput {
  readonly tokenHash: string;
  readonly revokedAt: Date;
}

/**
 * One Web Session row: the durable Customer Web login session AIHUB owns.
 *
 * `findExchangeableWebSession` answers only for a row that is neither revoked
 * nor expired, so an exchange never decides expiry for itself.
 *
 * `renewWebSession` leaves a session renewed inside the throttle unlocked.
 * Otherwise it locks the session before sampling database time, then applies the
 * forward-only sliding expiry and hourly throttle. A row that is revoked,
 * expired, renewed inside the throttle, or already expires later is reported as
 * not renewed.
 *
 * Per-session revocation is idempotent. Account-wide revocation belongs to
 * the password-reset transaction, not to this port.
 *
 * Expired and revoked rows are not purged; `0033_web_sessions.sql` carries the
 * `ponytail:` note naming the ceiling.
 */
export interface WebSessionRepositoryPort {
  /** Atomically creates a session for a still-active, unchanged password identity.
   * Returns false when credentials changed; throws when persistence failed.
   */
  createWebSession(input: CreateWebSessionInput): Promise<boolean>;
  findExchangeableWebSession(
    input: FindExchangeableWebSessionInput,
  ): Promise<ExchangeableWebSession | undefined>;
  /** Atomically binds the first key; it never replaces an existing thumbprint. */
  bindWebSessionProofKey(input: BindWebSessionProofKeyInput): Promise<boolean>;
  /** Answers whether the row was renewed; `false` is normal, not a failure. */
  renewWebSession(input: RenewWebSessionInput): Promise<boolean>;
  /** Answers whether a session was revoked; `false` is normal, not a failure. */
  revokeWebSession(input: RevokeWebSessionInput): Promise<boolean>;
}

export const WEB_SESSION_REPOSITORY = Symbol('WEB_SESSION_REPOSITORY');
