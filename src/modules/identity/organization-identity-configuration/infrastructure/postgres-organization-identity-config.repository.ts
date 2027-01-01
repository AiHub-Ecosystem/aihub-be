import { AppError } from '@/common/errors/app-error';
import { identityConfigPreconditionHolds } from '@/modules/identity/organization-identity-configuration/application/identity-config-precondition.policy';
import type {
  OrganizationIdentityConfig,
  OrganizationIdentityConfigRepositoryPort,
  SaveOrganizationIdentityConfigInput,
  SaveOrganizationIdentityConfigResult,
  StoredOrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  type IdentityConfigStatus,
  projectPublicJsonWebKeySet,
} from '@/modules/identity/shared/domain/organization-identity-config';

import { isRecord } from '@/common/is-record';
import {
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
  organizationStatusValue,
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
import {
  type PrismaTransactionClient,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

import {
  STORED_IDENTITY_CONFIG_ROW_CODECS,
  bigintDigitsValue,
  identityConfigFromRow,
  storedIdentityConfigFromRow,
} from './postgres-organization-identity-config-mapping';
import {
  ADVANCE_UNCHANGED_JWKS_CACHE_VERSION_SQL,
  INSERT_CONFIG_IF_ABSENT_SQL,
  INSERT_OR_UPDATE_CONFIG_SQL,
  SELECT_CONFIG_REVISION_FOR_UPDATE_SQL,
} from './postgres-organization-identity-config-sql';

export { STORED_CONFIG_COLUMNS_SQL } from './postgres-organization-identity-config-sql';
export { identityConfigFromRow, storedIdentityConfigFromRow };

type IdentityConfigRow = Record<string, unknown>;

export class PostgresOrganizationIdentityConfigRepository
  implements OrganizationIdentityConfigRepositoryPort
{
  constructor(
    private readonly client: IdentityRepositoryClient,
    private readonly readClient: IdentityRepositoryClient = client,
    private readonly admissionClient: IdentityRepositoryClient = readClient,
  ) {}

  async findActiveByOrganizationId(
    organizationId: string,
  ): Promise<OrganizationIdentityConfig | null> {
    const first = await this.firstRow(
      this.admissionClient,
      organizationId,
      'active',
    );
    if (first === undefined) {
      return null;
    }

    const record = identityConfigFromRow(first);
    if (record === undefined) {
      throw invalidIdentityData();
    }

    return record;
  }

  async findByOrganizationId(
    organizationId: string,
  ): Promise<StoredOrganizationIdentityConfig | null> {
    const first = await this.firstRow(this.readClient, organizationId, null);
    if (first === undefined) {
      return null;
    }

    const record = storedIdentityConfigFromRow(first);
    if (record === undefined) {
      throw invalidIdentityData();
    }

    return record;
  }

  async saveForOwner(
    input: SaveOrganizationIdentityConfigInput,
  ): Promise<SaveOrganizationIdentityConfigResult> {
    const stamp = auditStamp(input, input.userId, input.context.receivedAt);

    try {
      return await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) => {
          const organization = (
            (await identityRows(
              transaction,
              `SELECT status FROM organizations WHERE id = $1 FOR UPDATE`,
              [input.organizationId],
              { status: 'pg/text@1' },
            )) as readonly IdentityConfigRow[]
          )[0];
          if (!isRecord(organization)) {
            return { kind: 'forbidden' as const };
          }
          const organizationStatus = organizationStatusValue(
            organization,
            'status',
          );
          if (organizationStatus === undefined) {
            throw invalidIdentityData();
          }
          if (organizationStatus !== 'active') {
            return { kind: 'forbidden' as const };
          }

          const membership = (
            (await identityRows(
              transaction,
              `SELECT role, status
             FROM organization_members
             WHERE organization_id = $1 AND user_account_id = $2
             FOR UPDATE`,
              [input.organizationId, input.userId],
              { role: 'pg/text@1', status: 'pg/text@1' },
            )) as readonly IdentityConfigRow[]
          )[0];
          if (!isRecord(membership)) {
            return { kind: 'forbidden' as const };
          }
          const role = membershipRoleValue(membership, 'role');
          const status = membershipStatusValue(membership, 'status');
          if (role === undefined || status === undefined) {
            throw invalidIdentityData();
          }
          if (role !== 'owner' || status !== 'active') {
            return { kind: 'forbidden' as const };
          }

          return saveIdentityConfigChange(transaction, input, stamp);
        },
      );
    } catch (error) {
      return rethrowIdentityConfigWriteFailure(error);
    }
  }

  private async firstRow(
    client: IdentityRepositoryClient,
    organizationId: string,
    status: IdentityConfigStatus | null,
  ) {
    if (organizationId.trim().length === 0) {
      throw identityStoreError('Identity organization id is invalid');
    }

    try {
      return await identityTransaction(
        client,
        organizationId,
        async (transaction) => {
          const query = transaction.orm.public.OrganizationIdentityConfig.where(
            {
              organizationId,
            },
          ).with((builder) =>
            status === null ? undefined : builder.where({ status }),
          );
          const first =
            status === null
              ? await query
                  .select(
                    'organizationId',
                    'issuer',
                    'jwksUrl',
                    'publicKeysJwks',
                    'allowedAlgorithms',
                    'maxAssertionTtlSeconds',
                    'status',
                    'jwksCacheVersion',
                    'updatedAt',
                    'revision',
                  )
                  .first()
              : await query
                  .select(
                    'organizationId',
                    'issuer',
                    'jwksUrl',
                    'publicKeysJwks',
                    'allowedAlgorithms',
                    'maxAssertionTtlSeconds',
                    'status',
                    'jwksCacheVersion',
                  )
                  .first();
          return first ?? undefined;
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}

export async function saveIdentityConfigChange(
  transaction: PrismaTransactionClient,
  input: Omit<SaveOrganizationIdentityConfigInput, 'context' | 'userId'> & {
    readonly status?: IdentityConfigStatus;
  },
  stamp: ReturnType<typeof auditStamp>,
  claimIssuer = true,
): Promise<
  Exclude<SaveOrganizationIdentityConfigResult, { kind: 'forbidden' }>
> {
  if (input.precondition !== undefined) {
    const current = (
      (await identityRows(
        transaction,
        SELECT_CONFIG_REVISION_FOR_UPDATE_SQL,
        [input.organizationId],
        { revision: 'pg/int8@1' },
      )) as readonly IdentityConfigRow[]
    )[0];
    const revision = isRecord(current)
      ? bigintDigitsValue(current['revision'])
      : undefined;
    if (!identityConfigPreconditionHolds(input.precondition, revision)) {
      return { kind: 'precondition_failed' };
    }
  }

  const createOnly = input.precondition?.kind === 'absent';
  const written = (await identityRows(
    transaction,
    createOnly ? INSERT_CONFIG_IF_ABSENT_SQL : INSERT_OR_UPDATE_CONFIG_SQL,
    [
      input.organizationId,
      input.issuer,
      input.jwksUrl,
      input.publicKeysJwks === null
        ? null
        : JSON.stringify(input.publicKeysJwks),
      [...input.allowedAlgorithms],
      input.maxAssertionTtlSeconds,
      input.status ?? null,
      claimIssuer,
    ],
    STORED_IDENTITY_CONFIG_ROW_CODECS,
  )) as readonly IdentityConfigRow[];
  if (createOnly && written.length === 0) {
    return { kind: 'precondition_failed' };
  }

  const changed = written.length > 0;
  const row =
    written[0] ??
    (
      (await identityRows(
        transaction,
        ADVANCE_UNCHANGED_JWKS_CACHE_VERSION_SQL,
        [input.organizationId],
        STORED_IDENTITY_CONFIG_ROW_CODECS,
      )) as readonly IdentityConfigRow[]
    )[0];
  const config = storedIdentityConfigFromRow(row);
  if (config === undefined) {
    throw invalidIdentityData();
  }

  if (changed) {
    await recordOrganizationAuditEvent(transaction, stamp, {
      action: 'organization.identity_config_set',
      organizationId: input.organizationId,
      issuer: input.issuer,
      sourceKind: input.sourceKind,
      keyThumbprints: input.keyThumbprints,
    });
    if (config.jwksCacheVersion === undefined) {
      throw invalidIdentityData();
    }
    await recordSecurityJournalEntry(transaction, {
      act: 'organization.identity_config_set',
      organizationId: input.organizationId,
      state: {
        issuer: config.issuer,
        jwksUrl: config.jwksUrl,
        publicKeysJwks:
          config.publicKeysJwks === null
            ? null
            : projectPublicJsonWebKeySet(config.publicKeysJwks),
        allowedAlgorithms: config.allowedAlgorithms,
        maxAssertionTtlSeconds: config.maxAssertionTtlSeconds,
        status: config.status,
        revision: config.revision,
        jwksCacheVersion: config.jwksCacheVersion,
      },
    });
  }

  return { kind: changed ? 'saved' : 'unchanged', config };
}

export function rethrowIdentityConfigWriteFailure(error: unknown): never {
  if (error instanceof AppError) {
    throw error;
  }
  if (isIssuerConflict(error)) {
    throw new AppError({
      code: 'ORGANIZATION_IDENTITY_ISSUER_CONFLICT',
      message: 'Identity configuration conflicts with existing state',
      retryable: false,
    });
  }
  throw identityStoreUnavailable(error);
}

/**
 * Prisma wraps PostgreSQL uniqueness failures with the SQLSTATE and detail in
 * its metadata. Only those fields are inspected; query text and values stay
 * inside the error boundary.
 */
export function isIssuerConflict(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  const pending = [error];
  const seen = new Set<Record<string, unknown>>();
  while (pending.length > 0) {
    const failure = pending.pop();
    if (!isRecord(failure) || seen.has(failure)) {
      continue;
    }
    seen.add(failure);

    const constraint = failure['constraint'];
    const constraintName =
      typeof constraint === 'string'
        ? constraint
        : isRecord(constraint) && typeof constraint['index'] === 'string'
          ? constraint['index']
          : undefined;
    if (
      (failure['code'] === '23505' &&
        (constraintName === 'oic_issuer_uq' ||
          (typeof failure['message'] === 'string' &&
            failure['message'].includes('oic_issuer_uq')))) ||
      (failure['kind'] === 'UniqueConstraintViolation' &&
        constraintName === 'oic_issuer_uq')
    ) {
      return true;
    }

    for (const key of ['cause', 'meta', 'driverAdapterError']) {
      const nested = failure[key];
      if (isRecord(nested)) {
        pending.push(nested);
      }
    }
  }
  return false;
}
