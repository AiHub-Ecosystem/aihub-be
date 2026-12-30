import { AppError } from '@/common/errors/app-error';
import type {
  CreateOperatorApiKeyInput,
  CreateOperatorApiKeyResult,
  OperatorApiKeyPort,
  RevokeOperatorApiKeyInput,
  RevokeOperatorApiKeyResult,
} from '@/modules/identity/api-keys/application/operator-api-key.port';
import {
  type PrismaTransactionClient,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

import { isRecord } from '@/common/is-record';
import { findActiveAccountId } from '@/modules/identity/shared/infrastructure/active-account';
import {
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

// Creation keeps the operator CLI's own rule: the Organization must be active.
// Entitlements and the active-key cap are the Bearer path's, not this one's.
const LOCK_ACTIVE_ORGANIZATION_SQL = `
  SELECT 1 AS id
  FROM organizations
  WHERE id = $1
    AND status = 'active'
  FOR UPDATE
`;

// Locked on the key alone: an operator revokes by key id, and does so for an
// Organization in any status, including one that was suspended because a key
// leaked.
const LOCK_API_KEY_SQL = `
  SELECT
    organization_id,
    encode(key_hash, 'hex') AS hash_hex,
    name,
    key_prefix,
    status
  FROM api_keys
  WHERE id = $1
  FOR UPDATE
`;

export type OperatorApiKeyRevocationOutcome =
  | { readonly kind: 'key_not_found' }
  | { readonly kind: 'subject_mismatch' }
  | { readonly kind: 'unchanged'; readonly keyHash: string }
  | { readonly kind: 'revoked'; readonly keyHash: string };

export async function revokeOperatorApiKeyInTransaction(
  transaction: PrismaTransactionClient,
  input: {
    readonly apiKeyId: string;
    readonly expectedOrganizationId?: string;
    readonly actorUserAccountId: string;
    readonly requestId: string;
    readonly occurredAt: Date;
    readonly journalStamp?: {
      readonly entryId: string;
      readonly recordedAt: string;
    };
  },
): Promise<OperatorApiKeyRevocationOutcome> {
  // Locked on the key alone: an operator revokes by key id, including after Organization suspension.
  const keyRows = await identityRows(
    transaction,
    LOCK_API_KEY_SQL,
    [input.apiKeyId],
    {
      organization_id: 'pg/text@1',
      hash_hex: 'pg/text@1',
      name: 'pg/text@1',
      key_prefix: 'pg/text@1',
      status: 'pg/text@1',
    },
  );
  const row = keyRows[0];
  if (!isRecord(row)) return { kind: 'key_not_found' };
  const organizationId = stringValue(row, 'organization_id');
  const keyHash = stringValue(row, 'hash_hex');
  const name = stringValue(row, 'name');
  const keyPrefix = stringValue(row, 'key_prefix');
  if (
    organizationId === undefined ||
    keyHash === undefined ||
    name === undefined ||
    keyPrefix === undefined
  ) {
    throw invalidIdentityData();
  }
  if (
    input.expectedOrganizationId !== undefined &&
    organizationId !== input.expectedOrganizationId
  ) {
    return { kind: 'subject_mismatch' };
  }
  // A repeat is a delivery, not an act: it records nothing.
  if (row['status'] !== 'active') return { kind: 'unchanged', keyHash };

  // Only an active key changes, so a repeat keeps the moment the credential actually stopped working.
  await transaction.orm.public.ApiKey.where({
    id: input.apiKeyId,
    status: 'active',
  }).updateAndCount({ status: 'revoked', revokedAt: input.occurredAt });
  await recordOrganizationAuditEvent(
    transaction,
    auditStamp(
      { context: { requestId: input.requestId }, organizationId },
      input.actorUserAccountId,
      input.occurredAt,
      'self_declared_operator',
      input.journalStamp,
    ),
    {
      action: 'api_key.revoked',
      apiKeyId: input.apiKeyId,
      name,
      keyPrefix,
    },
  );
  await recordSecurityJournalEntry(transaction, {
    act: 'api_key.revoked',
    organizationId,
    state: { apiKeyId: input.apiKeyId },
  });
  return { kind: 'revoked', keyHash };
}

/**
 * The operator's side of key issuance and revocation. Each act and its audit
 * event commit together; the cache purge is the caller's, after commit, so a
 * Redis failure can never undo a recorded act.
 */
export class PostgresOperatorApiKeyRepository implements OperatorApiKeyPort {
  constructor(
    private readonly client: IdentityRepositoryClient & {
      close(): Promise<void>;
    },
  ) {}

  async createApiKey(
    input: CreateOperatorApiKeyInput,
  ): Promise<CreateOperatorApiKeyResult> {
    if (!/^[0-9a-f]{64}$/.test(input.keyHash)) {
      throw identityStoreError('Identity API key input is invalid');
    }

    try {
      return await identityTransaction(this.client, async (transaction) => {
        const actorId = await findActiveAccountId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) {
          return { kind: 'actor_invalid' as const };
        }

        const organizationRows = await identityRows(
          transaction,
          LOCK_ACTIVE_ORGANIZATION_SQL,
          [input.organizationId],
          { id: 'pg/int4@1' },
        );
        if (organizationRows.length !== 1) {
          return { kind: 'organization_unavailable' as const };
        }

        await transaction.orm.public.ApiKey.create({
          id: input.apiKeyId,
          organizationId: input.organizationId,
          keyHash: Buffer.from(input.keyHash, 'hex'),
          keyPrefix: input.keyPrefix,
          name: input.name,
          scopes: [...input.scopes],
          allowedEnvironments: [...input.allowedEnvironments],
          internal: input.internal === true,
        });
        await recordOrganizationAuditEvent(
          transaction,
          auditStamp(
            {
              context: { requestId: input.requestId },
              organizationId: input.organizationId,
            },
            actorId,
            input.occurredAt,
            'self_declared_operator',
          ),
          {
            action: 'api_key.created',
            apiKeyId: input.apiKeyId,
            name: input.name,
            keyPrefix: input.keyPrefix,
            scopes: input.scopes,
            allowedEnvironments: input.allowedEnvironments,
          },
        );

        return { kind: 'created' as const };
      });
    } catch (error) {
      throw this.storeError(error);
    }
  }

  async revokeApiKey(
    input: RevokeOperatorApiKeyInput,
  ): Promise<RevokeOperatorApiKeyResult> {
    try {
      return await identityTransaction(this.client, async (transaction) => {
        const actorId = await findActiveAccountId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) {
          return { kind: 'actor_invalid' as const };
        }

        const result = await revokeOperatorApiKeyInTransaction(transaction, {
          apiKeyId: input.apiKeyId,
          actorUserAccountId: actorId,
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        if (result.kind === 'subject_mismatch') throw invalidIdentityData();
        return result;
      });
    } catch (error) {
      throw this.storeError(error);
    }
  }

  async close(): Promise<void> {
    return this.client.close();
  }

  private storeError(error: unknown): AppError {
    return error instanceof AppError ? error : identityStoreUnavailable(error);
  }
}
