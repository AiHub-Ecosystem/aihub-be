import {
  admitSessionContinuation,
  authorizeMfaSession,
} from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import {
  LOCK_ACCOUNT_SQL,
  insertRefreshSession,
  lockOwningAccount,
} from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authDatabaseNow,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type {
  CreateRefreshSessionInput,
  RefreshSessionRepositoryPort,
  RefreshTokenRecord,
  RefreshTokenRotationResult,
  RotateRefreshTokenInput,
} from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { decideRefreshTokenRotation } from '@/modules/auth/web-sessions/application/refresh/refresh-token-rotation-policy';

/** The account a Refresh Token belongs to; the token's account never changes. */
const REFRESH_TOKEN_ACCOUNT_SQL =
  'SELECT user_account_id FROM refresh_tokens WHERE id = $1 AND token_hash = $2';
const REFRESH_TOKEN_OWNER_BY_HASH_SQL =
  'SELECT user_account_id FROM refresh_tokens WHERE token_hash = $1';
const REFRESH_TOKEN_OWNER_CODECS = { user_account_id: 'pg/text@1' } as const;
const REFRESH_TOKEN_CODECS = {
  id: 'pg/text@1',
  familyId: 'pg/text@1',
  userAccountId: 'pg/text@1',
  expiresAt: 'pg/timestamptz-date@1',
  usedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
  revokedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
  status: 'pg/text@1',
  usedAfter: 'pg/bool@1',
} as const;

/**
 * The refresh token and its account's status, locked for rotation. Only the
 * token row is locked here: the account is already held by the caller.
 * `usedAfter` says another token of the family has been used since this one,
 * so this is no longer the family's most recently rotated token.
 */
const LOCK_REFRESH_TOKEN_SQL = `
  SELECT token.id,
         token.family_id AS "familyId",
         token.user_account_id AS "userAccountId",
         token.expires_at AS "expiresAt",
         token.used_at AS "usedAt",
         token.revoked_at AS "revokedAt",
         account.status,
         EXISTS (
           SELECT 1
           FROM refresh_tokens newer
           WHERE newer.family_id = token.family_id
             AND newer.used_at > token.used_at
         ) AS "usedAfter"
  FROM refresh_tokens token
  JOIN user_accounts account ON account.id = token.user_account_id
  WHERE token.id = $1 AND token.token_hash = $2
  FOR UPDATE OF token
`;

interface RefreshTokenRow {
  readonly id: string;
  readonly familyId: string;
  readonly userAccountId: string;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  readonly revokedAt: Date | null;
}

/**
 * One Refresh Session family (ADR-0024): creation, lookup, rotation, and
 * revocation. Rotation consumes the presented token and stores its successor
 * in one transaction, and a used or revoked token revokes its whole family.
 */
export class PostgresRefreshSessionRepository
  implements RefreshSessionRepositoryPort
{
  constructor(private readonly client: AuthRepositoryClient) {}

  async createRefreshSession(
    input: CreateRefreshSessionInput,
  ): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, MFA factor, then session writes (ADR-0107).
      const admission = await authorizeMfaSession(
        transaction,
        input.userId,
        input.mfaProof,
        input.issuedAt,
        input.expectedPasswordHash,
      );
      if (admission === undefined) return false;
      await insertRefreshSession(transaction, input, admission);
      return true;
    });
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RefreshTokenRecord | undefined> {
    const token = await this.client.orm.public.RefreshToken.where({
      tokenHash,
    }).first();
    return token === null ? undefined : this.refreshTokenRecord(token);
  }

  async rotateRefreshToken(
    input: RotateRefreshTokenInput,
  ): Promise<RefreshTokenRotationResult> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: the User Account, then its tokens (ADR-0025). The token is
      // read again under the lock, so a reset that won the account first is
      // seen as a revoked token, and the two never wait on each other's rows.
      const owner = await authQueryRows(
        transaction,
        REFRESH_TOKEN_ACCOUNT_SQL,
        [input.tokenId, input.tokenHash],
        REFRESH_TOKEN_OWNER_CODECS,
      );
      const accountId = owner[0]?.['user_account_id'];
      if (typeof accountId !== 'string') {
        return { kind: 'invalid', reason: 'missing' };
      }
      await authQueryRows(transaction, LOCK_ACCOUNT_SQL, [accountId], {
        status: 'pg/text@1',
      });
      const rows = await authQueryRows<
        RefreshTokenRow & { status: string; usedAfter: boolean }
      >(
        transaction,
        LOCK_REFRESH_TOKEN_SQL,
        [input.tokenId, input.tokenHash],
        REFRESH_TOKEN_CODECS,
      );
      const row = rows[0];
      if (row === undefined) {
        return { kind: 'invalid', reason: 'missing' };
      }

      const admittedAt = await authDatabaseNow(transaction);

      const record = this.refreshTokenRecord(row);
      if (record === undefined) {
        return { kind: 'invalid', reason: 'missing' };
      }
      const decision = decideRefreshTokenRotation({
        record,
        accountStatus: row.status,
        now: admittedAt,
        latestUsed: !row.usedAfter,
      });
      if (decision.kind === 'invalid') {
        if (decision.revokeFamily) {
          await this.revokeFamily(transaction, record.familyId, admittedAt);
        }
        return { kind: 'invalid', reason: decision.reason };
      }
      if (decision.kind === 'grace') {
        // The successor handed out by the lost response may still be in
        // flight; revoke it before storing the retry's successor so the
        // family keeps exactly one live head.
        await transaction.orm.public.RefreshToken.where({
          familyId: record.familyId,
          usedAt: null,
          revokedAt: null,
        }).updateAndCount({ revokedAt: admittedAt });
      } else {
        await transaction.orm.public.RefreshToken.where({
          id: input.tokenId,
          usedAt: null,
          revokedAt: null,
        }).updateAndCount({ usedAt: admittedAt });
      }
      await insertRefreshSession(
        transaction,
        {
          userId: record.userId,
          token: input.successor,
          issuedAt: admittedAt,
        },
        admitSessionContinuation(record.userId),
      );
      return decision.kind === 'grace'
        ? { kind: 'grace_rotated', userId: record.userId }
        : { kind: 'rotated', userId: record.userId };
    });
  }

  async revokeRefreshFamilyByTokenHash(input: {
    readonly tokenHash: string;
    readonly now: Date;
  }): Promise<void> {
    await authTransaction(this.client, async (transaction) => {
      // Lock order: account, then token rows (ADR-0107), matching rotation.
      if (
        !(await lockOwningAccount(
          transaction,
          REFRESH_TOKEN_OWNER_BY_HASH_SQL,
          [input.tokenHash],
        ))
      ) {
        return;
      }
      const rows = await authQueryRows(
        transaction,
        `
          SELECT family_id
          FROM refresh_tokens
          WHERE token_hash = $1
          FOR UPDATE
        `,
        [input.tokenHash],
        { family_id: 'pg/text@1' },
      );
      const familyId = rows[0]?.['family_id'];
      if (typeof familyId !== 'string') {
        return;
      }
      await this.revokeFamily(transaction, familyId, input.now);
    });
  }

  private async revokeFamily(
    transaction: AuthTransactionClient,
    familyId: string,
    now: Date,
  ): Promise<void> {
    await transaction.orm.public.RefreshToken.where({
      familyId,
      revokedAt: null,
    }).updateAndCount({ revokedAt: now });
  }

  private refreshTokenRecord(
    row: RefreshTokenRow,
  ): RefreshTokenRecord | undefined {
    if (
      typeof row.id !== 'string' ||
      typeof row.familyId !== 'string' ||
      typeof row.userAccountId !== 'string' ||
      !(row.expiresAt instanceof Date) ||
      Number.isNaN(row.expiresAt.getTime()) ||
      (row.usedAt !== null && !(row.usedAt instanceof Date)) ||
      (row.revokedAt !== null && !(row.revokedAt instanceof Date))
    ) {
      return undefined;
    }
    return {
      tokenId: row.id,
      familyId: row.familyId,
      userId: row.userAccountId,
      expiresAt: row.expiresAt,
      usedAt: row.usedAt ?? undefined,
      revokedAt: row.revokedAt ?? undefined,
    };
  }
}
