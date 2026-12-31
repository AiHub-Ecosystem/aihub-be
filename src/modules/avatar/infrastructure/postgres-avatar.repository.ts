import { AppError, internalError } from '@/common/errors/app-error';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { lockUserAccountStatus } from '@/modules/auth/public/user-account-status';
import type {
  AvatarAuditEvent,
  AvatarRepositoryPort,
  AvatarUploadGrantRecord,
  RecordAvatarResult,
} from '@/modules/avatar/application/avatar-repository.port';
import {
  AVATAR_COMPLETION_LOCK_TRANSACTION_TIMEOUT_MS,
  AVATAR_LOCK_IDLE_TRANSACTION_TIMEOUT_MS,
} from '@/modules/avatar/application/upload/avatar-upload.policy';
import {
  type Avatar,
  isAvatarContentType,
} from '@/modules/avatar/domain/avatar';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  type UserAvatar,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

// The unique constraint on the account is what keeps one Avatar per account,
// including under two concurrent completions. The conflict target has to stay
// `(user_account_id)`: a collision on the asset id or the object key is a bug
// to surface, and `createMany({ skipDuplicates })` would swallow it.
const INSERT_SQL = `
  INSERT INTO user_avatars
    (id, user_account_id, object_key, content_type, byte_size, accepted_at)
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (user_account_id) DO NOTHING
  RETURNING id
`;
const AVATAR_USER_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS lock';
const AVATAR_IDLE_TIMEOUT_SQL =
  "SELECT set_config('idle_in_transaction_session_timeout', $1, true)";
const AVATAR_LOCK_TRANSACTION_OPTIONS = {
  ...CONTROL_PLANE_TRANSACTION_OPTIONS,
  timeout: AVATAR_COMPLETION_LOCK_TRANSACTION_TIMEOUT_MS,
};

/**
 * Both ceilings are read under the account's advisory lock and the grant is
 * written in the same transaction, so two concurrent requests cannot both
 * observe headroom (#374).
 */
const COUNT_ISSUED_IN_WINDOW_SQL = `
  SELECT count(*)::int AS count
  FROM user_avatar_upload_grants
  WHERE user_account_id = $1 AND created_at > $2
`;
const COUNT_OPEN_GRANTS_SQL = `
  SELECT count(*)::int AS count
  FROM user_avatar_upload_grants
  WHERE user_account_id = $1 AND status = 'open' AND expires_at > $2
`;
const INSERT_GRANT_SQL = `
  INSERT INTO user_avatar_upload_grants
    (id, user_account_id, object_key, status, created_at, expires_at)
  VALUES ($1, $2, $3, 'open', $4, $5)
`;
const INSERT_PENDING_PUBLICATION_SQL = `
  INSERT INTO avatar_pending_publications (object_key)
  VALUES ($1)
  ON CONFLICT (object_key) DO NOTHING
  RETURNING object_key
`;
const HAS_PENDING_PUBLICATION_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM avatar_pending_publications
    WHERE left(object_key, length($1)) = $1
  ) AS pending
`;
const ERASE_CLOSED_AVATAR_SQL = `
  DELETE FROM user_avatars AS avatar
  USING user_accounts AS account
  WHERE avatar.user_account_id = account.id
    AND avatar.user_account_id = $1
    AND account.status = 'closed'
    AND avatar.id = $2
`;
const ERASE_CLOSED_GRANTS_SQL = `
  DELETE FROM user_avatar_upload_grants AS upload_grant
  USING user_accounts AS account
  WHERE upload_grant.user_account_id = account.id
    AND upload_grant.user_account_id = $1
    AND account.status = 'closed'
`;
const CONSUME_GRANT_SQL = `
  UPDATE user_avatar_upload_grants
  SET status = 'consumed'
  WHERE user_account_id = $1 AND id = $2
`;
const INSERT_AUDIT_SQL = `
  INSERT INTO user_avatar_audits
    (id, user_account_id, actor_source, action, asset_id, request_id, occurred_at)
  VALUES ($1, $2, 'authenticated_user', $3, $4, $5, $6)
`;

const nextAuditId = prefixedIdGenerator('uaa_');

function grantLockKey(userId: string): string {
  return `avatar:grants:${userId}`;
}

interface CountRow {
  readonly count: number;
}

interface AvatarIdRow {
  readonly id: string;
}

interface PendingRow {
  readonly object_key: string;
}

interface PendingFlagRow {
  readonly pending: boolean;
}

interface AdvisoryLockRow {
  readonly lock: string;
}

interface IdleTimeoutRow {
  readonly set_config: string;
}

function storeError(cause: unknown): AppError {
  if (postgresTimeoutKind(cause) !== undefined) {
    return databaseUnavailableError(cause, 'Avatar store is unavailable');
  }
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Avatar store is unavailable',
    retryable: false,
    cause,
  });
}

function mapRow(row: UserAvatar | null): Avatar | undefined {
  if (row === null) {
    return undefined;
  }
  if (!isAvatarContentType(row.contentType)) {
    throw storeError(internalError('Avatar row is invalid'));
  }
  return {
    assetId: row.id,
    userId: row.userAccountId,
    objectKey: row.objectKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    acceptedAt: row.acceptedAt,
  };
}

export class PostgresAvatarRepository implements AvatarRepositoryPort {
  constructor(
    private readonly client: PrismaClient | PrismaTransactionClient,
  ) {}

  async withUserLock<T>(
    userId: string,
    operation: (repository: AvatarRepositoryPort) => Promise<T>,
  ): Promise<T> {
    if (!('transaction' in this.client)) {
      throw storeError(internalError('Avatar transaction is unavailable'));
    }
    try {
      return await this.client.transaction(async (transaction) => {
        await queryRawRows<IdleTimeoutRow>(
          transaction,
          AVATAR_IDLE_TIMEOUT_SQL,
          [`${AVATAR_LOCK_IDLE_TRANSACTION_TIMEOUT_MS}ms`],
          { set_config: 'pg/text@1' },
        );
        await queryRawRows<AdvisoryLockRow>(
          transaction,
          AVATAR_USER_LOCK_SQL,
          [`avatar:${userId}`],
          { lock: 'pg/text@1' },
        );
        return operation(new PostgresAvatarRepository(transaction));
      }, AVATAR_LOCK_TRANSACTION_OPTIONS);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeError(error);
    }
  }

  async findByUser(userId: string): Promise<Avatar | undefined> {
    return mapRow(
      await this.run(async () =>
        this.client.orm.public.UserAvatar.where({
          userAccountId: userId,
        }).first(),
      ),
    );
  }

  async lockAccountStatus(userId: string): Promise<string | undefined> {
    return this.run(async () => lockUserAccountStatus(this.client, userId));
  }

  async reservePublicWrite(objectKey: string): Promise<boolean> {
    const rows = await this.run(async () =>
      queryRawRows<PendingRow>(
        this.client,
        INSERT_PENDING_PUBLICATION_SQL,
        [objectKey],
        { object_key: 'pg/text@1' },
      ),
    );
    return rows.length === 1;
  }

  async settlePublicWrite(objectKey: string): Promise<void> {
    await this.run(async () =>
      this.client.orm.public.AvatarPendingPublication.where({
        objectKey,
      }).deleteAll(),
    );
  }

  async hasPendingPublicWrite(prefix: string): Promise<boolean> {
    const [row] = await this.run(async () =>
      queryRawRows<PendingFlagRow>(
        this.client,
        HAS_PENDING_PUBLICATION_SQL,
        [prefix],
        { pending: 'pg/bool@1' },
      ),
    );
    return row?.pending ?? false;
  }

  async eraseClosedAvatarRecords(
    userId: string,
    assetId: string | undefined,
  ): Promise<boolean> {
    return this.transaction(async (client) => {
      if (assetId !== undefined) {
        const deleted = await executeRaw(client, ERASE_CLOSED_AVATAR_SQL, [
          userId,
          assetId,
        ]);
        if (deleted !== 1)
          throw internalError('Avatar record changed during erasure');
      }
      const grants = await executeRaw(client, ERASE_CLOSED_GRANTS_SQL, [
        userId,
      ]);
      return assetId !== undefined || grants !== 0;
    });
  }

  async recordedObjectKeys(
    objectKeys: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (objectKeys.length === 0) {
      return new Set();
    }
    const rows = await this.run(async () =>
      this.client.orm.public.UserAvatar.where((avatar) =>
        avatar.objectKey.in([...objectKeys]),
      )
        .select('objectKey')
        .all(),
    );
    return new Set(rows.map((row) => row.objectKey));
  }

  async openUploadGrants(
    userId: string,
    now: Date,
  ): Promise<readonly AvatarUploadGrantRecord[]> {
    const rows = await this.run(async () =>
      this.client.orm.public.UserAvatarUploadGrant.where({
        userAccountId: userId,
        status: 'open',
      })
        .where((grant) => grant.expiresAt.gt(now))
        .select('id', 'objectKey', 'expiresAt')
        .orderBy((grant) => grant.createdAt.asc())
        .all(),
    );
    return rows.map((row) => ({
      assetId: row.id,
      objectKey: row.objectKey,
      expiresAt: row.expiresAt,
    }));
  }

  async grantUpload(
    grant: AvatarUploadGrantRecord & {
      readonly userId: string;
      readonly createdAt: Date;
    },
    limits: {
      readonly openLimit: number;
      readonly issuanceLimit: number;
      readonly issuanceWindowMs: number;
    },
  ): Promise<boolean> {
    return this.transaction(async (client) => {
      await queryRawRows<AdvisoryLockRow>(
        client,
        AVATAR_USER_LOCK_SQL,
        [grantLockKey(grant.userId)],
        { lock: 'pg/text@1' },
      );
      if ((await lockUserAccountStatus(client, grant.userId)) !== 'active')
        return false;
      const [open] = await queryRawRows<CountRow>(
        client,
        COUNT_OPEN_GRANTS_SQL,
        [grant.userId, grant.createdAt],
        { count: 'pg/int4@1' },
      );
      if ((open?.count ?? 0) >= limits.openLimit) return false;

      const [issued] = await queryRawRows<CountRow>(
        client,
        COUNT_ISSUED_IN_WINDOW_SQL,
        [
          grant.userId,
          new Date(grant.createdAt.getTime() - limits.issuanceWindowMs),
        ],
        { count: 'pg/int4@1' },
      );
      if ((issued?.count ?? 0) >= limits.issuanceLimit) return false;

      await executeRaw(client, INSERT_GRANT_SQL, [
        grant.assetId,
        grant.userId,
        grant.objectKey,
        grant.createdAt,
        grant.expiresAt,
      ]);
      return true;
    });
  }

  async consumeUploadGrant(userId: string, assetId: string): Promise<void> {
    await this.run(async () =>
      executeRaw(this.client, CONSUME_GRANT_SQL, [userId, assetId]),
    );
  }

  async record(
    avatar: Avatar,
    audit: AvatarAuditEvent,
  ): Promise<RecordAvatarResult> {
    const inserted = await this.transaction(async (client) => {
      const rows = await queryRawRows<AvatarIdRow>(
        client,
        INSERT_SQL,
        [
          avatar.assetId,
          avatar.userId,
          avatar.objectKey,
          avatar.contentType,
          avatar.byteSize,
          avatar.acceptedAt,
        ],
        { id: 'pg/text@1' },
      );
      if (rows.length === 1) {
        await this.appendAudit(client, avatar.userId, audit);
      }
      return rows;
    });
    if (inserted.length === 1) {
      return { kind: 'recorded', avatar };
    }

    const existing = await this.findByUser(avatar.userId);
    if (existing?.assetId === avatar.assetId) {
      return { kind: 'already_recorded', avatar: existing };
    }
    return { kind: 'exists' };
  }

  // Conditional on the asset the caller read: a concurrent change makes the
  // update match nothing, and the caller learns it lost rather than overwriting.
  async replace(
    previousAssetId: string,
    avatar: Avatar,
    audit: AvatarAuditEvent,
  ): Promise<boolean> {
    return this.transaction(async (client) => {
      const updated = await client.orm.public.UserAvatar.where({
        userAccountId: avatar.userId,
        id: previousAssetId,
      }).updateAndCount({
        id: avatar.assetId,
        objectKey: avatar.objectKey,
        contentType: avatar.contentType,
        byteSize: avatar.byteSize,
        acceptedAt: avatar.acceptedAt,
      });
      if (updated !== 1) return false;
      await this.appendAudit(client, avatar.userId, audit);
      return true;
    });
  }

  async remove(
    userId: string,
    assetId: string,
    audit: AvatarAuditEvent,
  ): Promise<boolean> {
    return this.transaction(async (client) => {
      const deleted = await client.orm.public.UserAvatar.where({
        userAccountId: userId,
        id: assetId,
      }).deleteAndCount();
      if (deleted !== 1) return false;
      await this.appendAudit(client, userId, audit);
      return true;
    });
  }

  /**
   * The audit event joins the change's transaction, so a change that rolls
   * back leaves no event behind and an event that cannot be written fails the
   * change (ADR-0035).
   */
  private async appendAudit(
    client: PrismaTransactionClient,
    userId: string,
    audit: AvatarAuditEvent,
  ): Promise<void> {
    await executeRaw(client, INSERT_AUDIT_SQL, [
      nextAuditId(audit.occurredAt),
      userId,
      audit.action,
      audit.assetId,
      audit.requestId,
      audit.occurredAt,
    ]);
  }

  private async transaction<T>(
    run: (client: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      // Inside `withUserLock` the client is already a transaction, and a
      // transaction client has no `transaction` of its own to open.
      if (!('transaction' in this.client)) {
        return await run(this.client);
      }
      return await this.client.transaction(
        async (transaction) => run(transaction),
        { timeout: AVATAR_LOCK_TRANSACTION_OPTIONS.timeout },
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeError(error);
    }
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw storeError(error);
    }
  }
}
