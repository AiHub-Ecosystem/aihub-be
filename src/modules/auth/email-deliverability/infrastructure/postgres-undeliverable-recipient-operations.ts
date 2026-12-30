import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  Cursor,
  ListingRow,
  ListingStatus,
  UndeliverableRecipientRepository,
} from '@/modules/auth/email-deliverability/application/undeliverable-recipient-operations.port';
import type {
  ListActiveOutsideKeyInput,
  RekeyActiveInput,
  RekeyActiveOutcome,
  RekeyKeyReference,
  RekeyableListing,
} from '@/modules/auth/email-deliverability/application/undeliverable-recipient-rekey';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
  lockUndeliverableRecipientFingerprints,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import {
  EnvelopeCipher,
  type EnvelopeKeyring,
} from '@/modules/auth/shared/infrastructure/envelope-cipher';
import {
  authQueryRows,
  authTransaction,
  isUniqueViolation,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type {
  PostgresRawParameter,
  PrismaClient,
  PrismaTransactionClient,
} from '@/modules/persistence/persistence.module';
import { UNDELIVERABLE_RECIPIENT_ADDRESS_CIPHER_MESSAGES } from './undeliverable-recipient-address-cipher';

export class PostgresUndeliverableRecipientRepository
  implements UndeliverableRecipientRepository
{
  constructor(
    private readonly client: PrismaClient & {
      readonly close: () => Promise<void>;
    },
    private readonly secrets: EnvelopeKeyring,
  ) {}

  async close(): Promise<void> {
    await this.client.close();
  }

  decrypt(ciphertext: string): string {
    try {
      return new EnvelopeCipher(
        this.secrets,
        'self-describing',
        'v1',
        UNDELIVERABLE_RECIPIENT_ADDRESS_CIPHER_MESSAGES,
      ).open(ciphertext, undefined);
    } catch (error) {
      throw internalError('Undeliverable Recipient address is unavailable', {
        cause: error,
      });
    }
  }

  fingerprintFor(keyVersion: string, address: string): string {
    const fingerprint = fingerprintAddresses(
      address,
      this.secrets,
      UNDELIVERABLE_RECIPIENT_PURPOSE,
    ).find(({ keyVersion: version }) => version === keyVersion);
    if (fingerprint === undefined) {
      throw internalError('Undeliverable Recipient address is unavailable');
    }
    return fingerprint.addressHmac;
  }

  seal(address: string): string {
    return new EnvelopeCipher(
      this.secrets,
      'self-describing',
      'v1',
      UNDELIVERABLE_RECIPIENT_ADDRESS_CIPHER_MESSAGES,
    ).seal(address);
  }

  currentKeyId(): string {
    return this.secrets.currentKeyId;
  }

  async keyReferences(): Promise<readonly RekeyKeyReference[]> {
    const rows = await authQueryRows<{
      readonly key_version: string;
      readonly active: number;
      readonly closed: number;
    }>(
      this.client,
      `SELECT key_version,
              count(*) FILTER (WHERE removed_at IS NULL)::int AS active,
              count(*) FILTER (WHERE removed_at IS NOT NULL)::int AS closed
       FROM undeliverable_recipients
       GROUP BY key_version
       ORDER BY key_version`,
      [],
      {
        key_version: 'pg/text@1',
        active: 'pg/int4@1',
        closed: 'pg/int4@1',
      },
    );
    return rows.map((row) => ({
      keyVersion: row.key_version,
      active: row.active,
      closed: row.closed,
    }));
  }

  async listActiveOutsideKey(
    input: ListActiveOutsideKeyInput,
  ): Promise<readonly RekeyableListing[]> {
    const rows = await authQueryRows<{
      readonly id: string;
      readonly key_version: string;
      readonly address_ciphertext: string;
      readonly address_hmac: string;
    }>(
      this.client,
      `SELECT id, key_version, address_ciphertext, address_hmac
       FROM undeliverable_recipients
       WHERE removed_at IS NULL AND key_version <> $1 AND id > $2
       ORDER BY id
       LIMIT $3`,
      [input.keyId, input.afterId, input.limit],
      {
        id: 'pg/text@1',
        key_version: 'pg/text@1',
        address_ciphertext: 'pg/text@1',
        address_hmac: 'pg/text@1',
      },
    );
    return rows.map((row) => ({
      id: row.id,
      keyVersion: row.key_version,
      addressCiphertext: row.address_ciphertext,
      addressHmac: row.address_hmac,
    }));
  }

  async countActiveOutsideKey(keyId: string): Promise<number> {
    const [row] = await authQueryRows<{ readonly count: number }>(
      this.client,
      `SELECT count(*)::int AS count
       FROM undeliverable_recipients
       WHERE removed_at IS NULL AND key_version <> $1`,
      [keyId],
      { count: 'pg/int4@1' },
    );
    return row?.count ?? 0;
  }

  async rekeyActive(input: RekeyActiveInput): Promise<RekeyActiveOutcome> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        await lockUndeliverableRecipientFingerprints(transaction, [
          { keyVersion: input.sourceKeyVersion, addressHmac: input.sourceHmac },
          { keyVersion: input.keyVersion, addressHmac: input.addressHmac },
        ]);
        const rows = await authQueryRows<{ readonly id: string }>(
          transaction,
          `UPDATE undeliverable_recipients
           SET key_version = $5, address_hmac = $6, address_ciphertext = $7
           WHERE id = $1 AND removed_at IS NULL
             AND key_version = $2 AND address_ciphertext = $3
             AND address_hmac = $4
           RETURNING id`,
          [
            input.id,
            input.sourceKeyVersion,
            input.sourceCiphertext,
            input.sourceHmac,
            input.keyVersion,
            input.addressHmac,
            input.addressCiphertext,
          ],
          { id: 'pg/text@1' },
        );
        return rows.length === 1 ? 'rekeyed' : 'changed';
      });
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate_active';
      throw error;
    }
  }

  async list(input: {
    readonly status: ListingStatus;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<{
    readonly rows: readonly ListingRow[];
    readonly nextCursor?: string;
  }> {
    const values: PostgresRawParameter[] = [];
    const clauses: string[] = [];
    if (input.status === 'active') clauses.push('removed_at IS NULL');
    if (input.status === 'removed') clauses.push('removed_at IS NOT NULL');
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      values.push(new Date(cursor.createdAt), cursor.id);
      clauses.push(
        `(created_at, id) < ($${values.length - 1}, $${values.length})`,
      );
    }
    values.push(input.limit + 1);
    const rows = await authQueryRows<ListingRow>(
      this.client,
      `SELECT id, address_ciphertext, reason, first_event_at, last_event_at,
              event_count, created_at, removed_at, removed_reason,
              removed_request_id, removed_actor_source
       FROM undeliverable_recipients
       ${clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`}
       ORDER BY created_at DESC, id DESC
       LIMIT $${values.length}`,
      values,
      {
        id: 'pg/text@1',
        address_ciphertext: 'pg/text@1',
        reason: 'pg/text@1',
        first_event_at: 'pg/timestamptz-date@1',
        last_event_at: 'pg/timestamptz-date@1',
        event_count: 'pg/int4@1',
        created_at: 'pg/timestamptz-date@1',
        removed_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
        removed_reason: { codecId: 'pg/text@1', nullable: true },
        removed_request_id: { codecId: 'pg/text@1', nullable: true },
        removed_actor_source: { codecId: 'pg/text@1', nullable: true },
      },
    );
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      rows: page,
      ...(rows.length > input.limit && last !== undefined
        ? { nextCursor: encodeCursor(last.created_at, last.id) }
        : {}),
    };
  }

  async remove(input: {
    readonly id: string;
    readonly reason: string;
    readonly requestId: string;
    readonly occurredAt: Date;
    readonly dryRun: boolean;
  }): Promise<
    | 'removed'
    | 'already_removed'
    | 'not_found'
    | 'would_remove'
    | 'would_already_removed'
  > {
    const apply = async (transaction: PrismaTransactionClient) => {
      const rows = await authQueryRows<{ readonly removed_at: Date | null }>(
        transaction,
        'SELECT removed_at FROM undeliverable_recipients WHERE id = $1 FOR UPDATE',
        [input.id],
        { removed_at: { codecId: 'pg/timestamptz-date@1', nullable: true } },
      );
      const row = rows[0];
      if (row === undefined) return 'not_found' as const;
      if (row.removed_at !== null) return 'already_removed' as const;
      if (!input.dryRun) {
        await authQueryRows(
          transaction,
          `UPDATE undeliverable_recipients
           SET removed_at = $2, removed_reason = $3,
               removed_request_id = $4, removed_actor_source = 'self_declared_operator'
           WHERE id = $1`,
          [input.id, input.occurredAt, input.reason, input.requestId],
        );
      }
      return input.dryRun ? ('would_remove' as const) : ('removed' as const);
    };
    if (input.dryRun) {
      const rows = await authQueryRows<{ readonly removed_at: Date | null }>(
        this.client,
        'SELECT removed_at FROM undeliverable_recipients WHERE id = $1',
        [input.id],
        { removed_at: { codecId: 'pg/timestamptz-date@1', nullable: true } },
      );
      const row = rows[0];
      if (row === undefined) return 'not_found';
      return row.removed_at === null ? 'would_remove' : 'would_already_removed';
    }
    return authTransaction(this.client, apply);
  }
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
  ).toString('base64url');
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    );
    if (
      !isRecord(parsed) ||
      typeof parsed['createdAt'] !== 'string' ||
      typeof parsed['id'] !== 'string'
    )
      throw internalError('operator cursor is invalid');
    const createdAt = parsed['createdAt'];
    const id = parsed['id'];
    const date = new Date(createdAt);
    if (Number.isNaN(date.getTime()) || id.length === 0)
      throw internalError('operator cursor is invalid');
    return { createdAt, id };
  } catch {
    throw internalError('operator cursor is invalid');
  }
}
