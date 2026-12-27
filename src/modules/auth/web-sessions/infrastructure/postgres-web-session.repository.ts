import { authorizeMfaSession } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import {
  type AuthRepositoryClient,
  authDatabaseNow,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { insertWebSession } from '@/modules/auth/shared/infrastructure/web-session-statements';
import type {
  CreateWebSessionInput,
  ExchangeableWebSession,
  FindExchangeableWebSessionInput,
  RenewWebSessionInput,
  RevokeWebSessionInput,
  WebSessionRepositoryPort,
} from '@/modules/auth/web-sessions/application/web-session-repository.port';

/** Stores only the token hash; see `insertWebSession` for the renewal baseline. */
export class PostgresWebSessionRepository implements WebSessionRepositoryPort {
  constructor(private readonly client: AuthRepositoryClient) {}

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, MFA factor, then session writes (ADR-0107).
      const admission = await authorizeMfaSession(
        transaction,
        input.userId,
        input.mfaProof,
        input.now,
        input.expectedPasswordHash,
      );
      if (admission === undefined) return false;

      await insertWebSession(
        transaction,
        {
          id: input.sessionId,
          userId: input.userId,
          tokenHash: input.token.hash,
          createdAt: input.now,
          expiresAt: input.token.expiresAt,
        },
        admission,
      );
      return true;
    });
  }

  async findExchangeableWebSession(
    input: FindExchangeableWebSessionInput,
  ): Promise<ExchangeableWebSession | undefined> {
    const rows = await authQueryRows<{
      id: string;
      userAccountId: string;
      proofKeyJkt: string | null;
    }>(
      this.client,
      `SELECT id, user_account_id AS "userAccountId", proof_key_jkt AS "proofKeyJkt"
       FROM web_sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
      [input.tokenHash],
    );
    const session = rows[0];
    return session === undefined
      ? undefined
      : {
          sessionId: session.id,
          userId: session.userAccountId,
          ...(session.proofKeyJkt === null
            ? {}
            : { proofKeyJkt: session.proofKeyJkt }),
        };
  }

  async bindWebSessionProofKey(
    input: Parameters<WebSessionRepositoryPort['bindWebSessionProofKey']>[0],
  ): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      const rows = await authQueryRows<{ id: string }>(
        transaction,
        'SELECT id FROM web_sessions WHERE token_hash = $1 FOR UPDATE',
        [input.tokenHash],
      );
      const sessionId = rows[0]?.id;
      if (sessionId === undefined) return false;

      const admittedAt = await authDatabaseNow(transaction);
      const bound = await transaction.webSession.updateMany({
        where: {
          id: sessionId,
          revokedAt: null,
          expiresAt: { gt: admittedAt },
          proofKeyJkt: null,
        },
        data: { proofKeyJkt: input.proofKeyJkt },
      });
      return bound.count > 0;
    });
  }

  /**
   * Samples the database clock after locking the row, then applies the
   * forward-only sliding expiry and hourly write throttle in the transaction.
   *
   * Nearly every exchange falls inside the throttle, so one plain read skips the
   * lock for it. The read decides nothing else: `last_renewed_at` only moves
   * forward, so a skipped renewal is at worst left to the next exchange.
   */
  async renewWebSession(input: RenewWebSessionInput): Promise<boolean> {
    const due = await this.client.webSession.findFirst({
      where: {
        tokenHash: input.tokenHash,
        revokedAt: null,
        lastRenewedAt: {
          lte: new Date(input.now.getTime() - input.renewalIntervalMs),
        },
      },
      select: { id: true },
    });
    if (due === null) return false;

    return authTransaction(this.client, async (transaction) => {
      const rows = await authQueryRows<{ id: string }>(
        transaction,
        'SELECT id FROM web_sessions WHERE token_hash = $1 FOR UPDATE',
        [input.tokenHash],
      );
      const sessionId = rows[0]?.id;
      if (sessionId === undefined) return false;

      const renewedAt = await authDatabaseNow(transaction);
      const expiresAt = new Date(renewedAt.getTime() + input.ttlMs);
      const renewed = await transaction.webSession.updateMany({
        where: {
          id: sessionId,
          revokedAt: null,
          expiresAt: { gt: renewedAt, lt: expiresAt },
          lastRenewedAt: {
            lte: new Date(renewedAt.getTime() - input.renewalIntervalMs),
          },
        },
        data: { expiresAt, lastRenewedAt: renewedAt },
      });
      return renewed.count > 0;
    });
  }

  /**
   * Idempotent by construction: one conditional `UPDATE` keyed by the stored
   * hash, so an unknown, already-revoked, and live session all take the same
   * statement and the last two answer whether a row moved rather than
   * distinguishing themselves. No read, no lock, no account-wide revocation:
   * this is the presented session and nothing else.
   */
  async revokeWebSession(input: RevokeWebSessionInput): Promise<boolean> {
    const revoked = await this.client.webSession.updateMany({
      where: { tokenHash: input.tokenHash, revokedAt: null },
      data: { revokedAt: input.revokedAt },
    });
    return revoked.count > 0;
  }
}
