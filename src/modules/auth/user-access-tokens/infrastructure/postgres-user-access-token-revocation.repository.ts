import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import {
  type AuthRepositoryClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { UserAccessTokenRevocationRecordPort } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';

const REVOKE_SQL = `
  INSERT INTO user_access_token_revocations (
    issuer, jti, effective_expires_at
  ) VALUES ($1, $2, $3)
  ON CONFLICT (issuer, jti) DO UPDATE
    SET effective_expires_at = GREATEST(
      user_access_token_revocations.effective_expires_at,
      EXCLUDED.effective_expires_at
    )
`;

const IS_REVOKED_SQL = `
  SELECT EXISTS (
    SELECT 1
    FROM user_access_token_revocations
    WHERE issuer = $1 AND jti = $2 AND effective_expires_at >= $3
  ) AS revoked
`;

const LIST_ACTIVE_REVOCATIONS_SQL = `
  SELECT issuer, jti
  FROM user_access_token_revocations
  WHERE effective_expires_at >= $1
`;

function rethrowDatabaseFailure(error: unknown): never {
  if (isPostgresUnavailable(error)) {
    throw databaseUnavailableError(error);
  }
  throw error;
}

export class PostgresUserAccessTokenRevocationRepository
  implements UserAccessTokenRevocationRecordPort
{
  constructor(private readonly client: AuthRepositoryClient) {}

  async revoke(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly effectiveExpiresAt: Date;
  }): Promise<void> {
    try {
      await authQueryRows(this.client, REVOKE_SQL, [
        input.issuer,
        input.jti,
        input.effectiveExpiresAt,
      ]);
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async isRevoked(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      const rows = await authQueryRows<{ readonly revoked: boolean }>(
        this.client,
        IS_REVOKED_SQL,
        [input.issuer, input.jti, input.now],
        { revoked: 'pg/bool@1' },
      );
      return rows[0]?.revoked === true;
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async listActiveRevocations(
    now: Date = new Date(),
  ): Promise<readonly { readonly issuer: string; readonly jti: string }[]> {
    try {
      return await authQueryRows<{
        readonly issuer: string;
        readonly jti: string;
      }>(this.client, LIST_ACTIVE_REVOCATIONS_SQL, [now], {
        issuer: 'pg/text@1',
        jti: 'pg/text@1',
      });
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }
}
