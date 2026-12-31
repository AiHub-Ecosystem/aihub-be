import {
  type PrismaTransactionClient,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  hasRequiredOrganizationApiKeyEntitlements,
  reachedOrganizationApiKeyLimit,
} from '@/modules/identity/api-keys/application/organization-api-key-policy';
import type {
  CreateOrganizationApiKeyRecordInput,
  CreateOrganizationApiKeyRecordResult,
  FindApiKeyRecordInput,
  ListOrganizationApiKeysInput,
  OrganizationApiKeyPort,
  OrganizationApiKeyRecord,
  RevokeOrganizationApiKeyRecordInput,
  RevokeOrganizationApiKeyRecordResult,
  RotateOrganizationApiKeyRecordInput,
  RotateOrganizationApiKeyRecordResult,
} from '@/modules/identity/api-keys/application/organization-api-key.port';
import { apiKeyStatus } from '@/modules/identity/api-keys/domain/api-key';
import {
  dateValue,
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';

import { isOrganizationContextAllowed } from '@/modules/identity/shared/application/organization-context-policy';
import {
  LOCK_API_KEY_FOR_REVOKE_SQL,
  LOCK_API_KEY_SQL,
  handlingAttributionValue,
} from '@/modules/identity/shared/infrastructure/organization-api-key-attribution';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { lockOrganizationAndAuthorize } from './organization-api-key-caller-authority';

import {
  type ApiKeyRotationLookupRow,
  lockApiKeyForRevokeRowCodecs,
  lockApiKeyRowCodecs,
  mapListRow,
} from './postgres-organization-api-key-mapping';

export class PostgresOrganizationApiKeyRepository
  implements OrganizationApiKeyPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  /** Every key mutation declares its Organization before any statement runs. */
  private async scoped<T>(
    organizationId: string,
    callback: (transaction: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    return identityTransaction(this.client, organizationId, callback);
  }

  async rotateApiKey(
    input: RotateOrganizationApiKeyRecordInput,
  ): Promise<RotateOrganizationApiKeyRecordResult> {
    if (
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0 ||
      input.apiKeyId.trim().length === 0 ||
      input.replacementId.trim().length === 0 ||
      !/^[0-9a-f]{64}$/.test(input.keyHash)
    ) {
      throw identityStoreError('Identity API key rotation input is invalid');
    }

    try {
      return await this.scoped(input.organizationId, async (transaction) => {
        // ADR-0188 (decision 2): the caller is re-read under the Organization
        // lock, so a disable or demotion that committed while this request
        // waited refuses it instead of leaving a fresh credential behind.
        const locked = await lockOrganizationAndAuthorize(
          transaction,
          input,
          'api_key_rotate',
        );
        if (locked.kind === 'refusal') {
          return { kind: locked.refusal } as const;
        }

        const keyRows = await identityRows(
          transaction,
          LOCK_API_KEY_SQL,
          [input.apiKeyId, input.organizationId],
          lockApiKeyRowCodecs(),
        );
        const key = keyRows[0];
        if (!isRecord(key)) {
          return { kind: 'key_not_found' as const };
        }

        // Read only now that both locks are held: an expiry that passed while
        // this request waited must refuse it, not mint a key dead at birth.
        const now = input.now();

        if (typeof key['trial_user_id'] === 'string') {
          return { kind: 'key_not_rotatable' as const };
        }

        const retiredKeyHash = stringValue(key, 'key_hash_hex');
        const retiredKeyPrefix = stringValue(key, 'key_prefix');
        const name = stringValue(key, 'name');
        const scopes = stringArrayValue(key, 'scopes');
        const allowedEnvironments = stringArrayValue(
          key,
          'allowed_environments',
        );
        const expiresAt = dateValue(key, 'expires_at');
        const createdByUsername = handlingAttributionValue(
          key,
          'createdByUsername',
        );
        const storedCreatedBy = handlingAttributionValue(
          key,
          'createdByUserId',
        );
        if (
          retiredKeyHash === undefined ||
          retiredKeyPrefix === undefined ||
          name === undefined ||
          scopes === undefined ||
          allowedEnvironments === undefined ||
          createdByUsername === undefined ||
          storedCreatedBy === undefined ||
          // `undefined` is an unreadable value; `null` is a key with no expiry.
          expiresAt === undefined
        ) {
          throw invalidIdentityData();
        }

        if (key['status'] !== 'active' && key['status'] !== 'revoked') {
          return { kind: 'key_not_rotatable' as const };
        }
        if (
          apiKeyStatus({ status: key['status'], expiresAt }, now) !== 'active'
        ) {
          return { kind: 'key_not_rotatable' as const };
        }

        // The replacement was chosen from the allowlist the application read;
        // a changed allowlist means that choice may no longer be valid.
        if (
          allowedEnvironments.join(',') !==
          input.retiredAllowedEnvironments.join(',')
        ) {
          return { kind: 'key_not_rotatable' as const };
        }

        await transaction.orm.public.ApiKey.where({
          id: input.apiKeyId,
        }).updateAndCount({ status: 'revoked', revokedAt: now });

        // Rotation narrows environment authority to one. It is exempt from the
        // active-key cap because it never changes how many keys are active.
        // The replacement keeps the creator and records this caller as the last
        // rotator, so the attribution follows the credential (ADR-0027 as amended).
        const { createdAt } = await transaction.orm.public.ApiKey.create({
          id: input.replacementId,
          organizationId: input.organizationId,
          keyHash: Buffer.from(input.keyHash, 'hex'),
          keyPrefix: input.keyPrefix,
          name,
          scopes: [...scopes],
          allowedEnvironments: [...input.replacementAllowedEnvironments],
          expiresAt: expiresAt ?? null,
          // The stored creator wins, even when nobody is recorded: falling
          // back to the caller would attribute a successor to whoever
          // rotated it.
          createdBy: storedCreatedBy,
          lastRotatedBy: input.actorUserId,
        });

        await recordOrganizationAuditEvent(
          transaction,
          auditStamp(input, input.actorUserId, now),
          {
            action: 'api_key.rotated',
            apiKeyId: input.apiKeyId,
            name,
            keyPrefix: retiredKeyPrefix,
            replacementId: input.replacementId,
            replacementKeyPrefix: input.keyPrefix,
            scopes,
            allowedEnvironments: input.replacementAllowedEnvironments,
          },
        );
        await recordSecurityJournalEntry(transaction, {
          act: 'api_key.rotated',
          organizationId: input.organizationId,
          state: {
            apiKeyId: input.apiKeyId,
            replacementId: input.replacementId,
          },
        });

        return {
          kind: 'rotated' as const,
          retiredKeyHash,
          name,
          scopes,
          allowedEnvironments: [...input.replacementAllowedEnvironments],
          expiresAt: expiresAt ?? null,
          createdAt,
          createdByUsername,
          lastRotatedByUsername: input.rotatedByUsername,
        };
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }

  async revokeApiKey(
    input: RevokeOrganizationApiKeyRecordInput,
  ): Promise<RevokeOrganizationApiKeyRecordResult> {
    if (
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0 ||
      input.apiKeyId.trim().length === 0
    ) {
      throw identityStoreError('Identity API key revocation input is invalid');
    }

    try {
      return await this.scoped(input.organizationId, async (transaction) => {
        // ADR-0188 (decision 2): a caller demoted or disabled while this
        // request waited is refused here, so a revoked-then-reread key cannot
        // be closed by an authority that no longer exists.
        const locked = await lockOrganizationAndAuthorize(
          transaction,
          input,
          'api_key_revoke',
        );
        if (locked.kind === 'refusal') {
          return { kind: locked.refusal } as const;
        }

        const keyRows = await identityRows(
          transaction,
          LOCK_API_KEY_FOR_REVOKE_SQL,
          [input.apiKeyId, input.organizationId],
          lockApiKeyForRevokeRowCodecs(),
        );
        const row = keyRows[0];
        if (!isRecord(row)) {
          return { kind: 'key_not_found' as const };
        }

        const keyHash = stringValue(row, 'key_hash_hex');
        if (keyHash === undefined) {
          throw invalidIdentityData();
        }

        // Only an active key is changed. A key already withdrawn keeps the
        // moment it was withdrawn at: the record should say when the credential
        // actually stopped working, not when somebody last asked for it again.
        await transaction.orm.public.ApiKey.where({
          id: input.apiKeyId,
          status: 'active',
        }).updateAndCount({ status: 'revoked', revokedAt: input.now });

        // Reported as withdrawn whether this request changed it or a previous
        // one did: revocation is state-idempotent.
        const key = mapListRow({ ...row, status: 'revoked' });
        if (key === undefined) {
          throw invalidIdentityData();
        }

        // Only the request that actually withdrew the key is an act. The
        // repeat that finds it already withdrawn changed nothing, and a trail
        // that records deliveries is diluted by the retries this boundary
        // deliberately invites.
        if (row['status'] === 'active') {
          await recordOrganizationAuditEvent(
            transaction,
            auditStamp(input, input.actorUserId, input.now),
            {
              action: 'api_key.revoked',
              apiKeyId: key.apiKeyId,
              name: key.name,
              keyPrefix: key.keyPrefix,
            },
          );
          await recordSecurityJournalEntry(transaction, {
            act: 'api_key.revoked',
            organizationId: input.organizationId,
            state: { apiKeyId: key.apiKeyId },
          });
        }

        return { kind: 'revoked' as const, keyHash, key };
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }

  async listApiKeys(
    input: ListOrganizationApiKeysInput,
  ): Promise<readonly OrganizationApiKeyRecord[]> {
    if (
      typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit <= 0 ||
      (input.after !== undefined &&
        (!(input.after.createdAt instanceof Date) ||
          Number.isNaN(input.after.createdAt.getTime()) ||
          typeof input.after.id !== 'string' ||
          input.after.id.trim().length === 0)) ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0
    ) {
      throw identityStoreError('Identity API key query is invalid');
    }

    // One page of the live-credential inventory (ADR-0251). Revoked rows stay
    // durable and unlisted, internal rows are not customer credentials and
    // never appear, and the organization predicate is the only thing standing
    // between one tenant and another's key inventory. Ordering is newest-first
    // with the identifier as a deterministic tie-break, so the keyset steps
    // strictly below the previous page's last (createdAt, id). Same-millisecond
    // mint order is process-local and does not imply commit order.
    let rows: readonly unknown[];
    try {
      const after = input.after;
      rows = await this.scoped(input.organizationId, async (transaction) =>
        transaction.orm.public.ApiKey.where((key, { fns }) =>
          fns.and(
            key.organizationId.eq(input.organizationId),
            key.status.eq('active'),
            key.internal.eq(false),
          ),
        )
          .with((query) =>
            after === undefined
              ? undefined
              : query.where((key, { fns }) =>
                  fns.or(
                    key.createdAt.lt(after.createdAt),
                    fns.and(
                      key.createdAt.eq(after.createdAt),
                      key.id.lt(after.id),
                    ),
                  ),
                ),
          )
          .select(
            'id',
            'name',
            'keyPrefix',
            'scopes',
            'allowedEnvironments',
            'status',
            'expiresAt',
            'lastUsedAt',
            'createdAt',
          )
          .include('userAccounts', (account) => account.select('username'))
          .include('userAccountsUserAccounts', (account) =>
            account.select('username'),
          )
          .orderBy([(key) => key.createdAt.desc(), (key) => key.id.desc()])
          .limit(input.limit)
          .all(),
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }

    // An invalid projection fails the whole request rather than quietly
    // yielding a partial inventory.
    return rows.map((row) => {
      if (!isRecord(row)) {
        throw invalidIdentityData();
      }
      const record = mapListRow({
        ...row,
        createdByAccount: row['userAccounts'],
        lastRotatedByAccount: row['userAccountsUserAccounts'],
      });
      if (record === undefined) {
        throw invalidIdentityData();
      }
      return record;
    });
  }

  async findApiKeyRecord(
    input: FindApiKeyRecordInput,
  ): Promise<OrganizationApiKeyRecord | undefined> {
    if (
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0 ||
      input.apiKeyId.trim().length === 0
    ) {
      throw identityStoreError('Identity API key query is invalid');
    }

    // Rotation's lookup, not the inventory read: every status-filtered row is
    // found by id within its Organization, internal ones included, exactly as
    // the pre-pagination scan found them (ADR-0251 leaves rotation mechanics
    // to #937). Only active rows qualify, again as the scan saw them.
    let row: ApiKeyRotationLookupRow | null | undefined;
    try {
      row = (await this.scoped(input.organizationId, async (transaction) =>
        transaction.orm.public.ApiKey.where({
          id: input.apiKeyId,
          organizationId: input.organizationId,
          status: 'active',
        })
          .select(
            'id',
            'name',
            'keyPrefix',
            'scopes',
            'allowedEnvironments',
            'status',
            'expiresAt',
            'lastUsedAt',
            'createdAt',
          )
          .include('userAccounts', (account) => account.select('username'))
          .include('userAccountsUserAccounts', (account) =>
            account.select('username'),
          )
          .first(),
      )) as ApiKeyRotationLookupRow | null | undefined;
    } catch (error) {
      throw identityStoreUnavailable(error);
    }

    if (row === null || row === undefined) {
      return undefined;
    }
    const record = mapListRow({
      ...row,
      createdByAccount: row.userAccounts,
      lastRotatedByAccount: row.userAccountsUserAccounts,
    });
    if (record === undefined) {
      throw invalidIdentityData();
    }
    return record;
  }

  async createApiKey(
    input: CreateOrganizationApiKeyRecordInput,
  ): Promise<CreateOrganizationApiKeyRecordResult> {
    if (
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.organizationId.trim().length === 0 ||
      !/^[0-9a-f]{64}$/.test(input.keyHash) ||
      input.scopes.length === 0 ||
      input.allowedEnvironments.length === 0 ||
      !Number.isInteger(input.activeKeyLimit) ||
      input.activeKeyLimit <= 0
    ) {
      throw identityStoreError('Identity API key input is invalid');
    }

    try {
      return await this.scoped(input.organizationId, async (transaction) => {
        // ADR-0188 (decision 2): an admin disabled during an incident must not
        // complete a concurrent creation and walk away with a fresh
        // credential. The same evaluation refuses a suspended Organization.
        const locked = await lockOrganizationAndAuthorize(
          transaction,
          input,
          'api_key_create',
        );
        if (locked.kind === 'refusal') {
          return { kind: locked.refusal } as const;
        }
        const organization = locked.organization;

        // The application validated the expiry before this transaction waited
        // for its lock; it may have passed since.
        if (
          apiKeyStatus(
            { status: 'active', expiresAt: input.expiresAt },
            input.now(),
          ) !== 'active'
        ) {
          return { kind: 'expiry_elapsed' as const };
        }

        const entitlements = stringArrayValue(organization, 'entitlements');
        if (entitlements === undefined) {
          throw invalidIdentityData();
        }
        if (
          !hasRequiredOrganizationApiKeyEntitlements(
            entitlements,
            input.requiredEntitlements,
          )
        ) {
          return { kind: 'entitlements_missing' as const };
        }

        // The limit counts customer API keys alone (ADR-0251): internal keys
        // are AIHUB's own credentials and never consume a slot, while
        // operator-minted customer keys do.
        const activeKeys = await transaction.orm.public.ApiKey.where({
          organizationId: input.organizationId,
          status: 'active',
          internal: false,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count);
        if (reachedOrganizationApiKeyLimit(activeKeys, input.activeKeyLimit)) {
          return { kind: 'limit_reached' as const };
        }

        const { createdAt } = await transaction.orm.public.ApiKey.create({
          id: input.apiKeyId,
          organizationId: input.organizationId,
          keyHash: Buffer.from(input.keyHash, 'hex'),
          keyPrefix: input.keyPrefix,
          name: input.name,
          scopes: [...input.scopes],
          allowedEnvironments: [...input.allowedEnvironments],
          expiresAt: input.expiresAt,
          createdBy: input.actorUserId,
        });

        await recordOrganizationAuditEvent(
          transaction,
          auditStamp(input, input.actorUserId, createdAt),
          {
            action: 'api_key.created',
            apiKeyId: input.apiKeyId,
            name: input.name,
            keyPrefix: input.keyPrefix,
            scopes: input.scopes,
            allowedEnvironments: input.allowedEnvironments,
          },
        );

        return { kind: 'created' as const, createdAt };
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }
}
