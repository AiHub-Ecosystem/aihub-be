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
  IDENTITY_CONFIG_ALGORITHMS,
  type IdentityConfigAlgorithm,
  type IdentityConfigStatus,
  isSafeJwksUrl,
  parsePublicJsonWebKeySet,
} from '@/modules/identity/organization-identity-configuration/domain/organization-identity-config';

import { isRecord } from '@/common/is-record';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/audit/infrastructure/organization-audit-event.store';
import {
  dateValue,
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
  nullableStringValue,
  oneOf,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

type IdentityConfigRow = Record<string, unknown>;

const ACTIVE_CONFIG_COLUMNS_SQL = `
  organization_id AS "organizationId",
  issuer,
  jwks_url AS "jwksUrl",
  public_keys_jwks AS "publicKeysJwks",
  allowed_algorithms AS "allowedAlgorithms",
  max_assertion_ttl_seconds AS "maxAssertionTtlSeconds",
  status,
  jwks_cache_version AS "jwksCacheVersion"
`;

export const STORED_CONFIG_COLUMNS_SQL = `${ACTIVE_CONFIG_COLUMNS_SQL},
  updated_at AS "updatedAt",
  revision
`;

// The same columns, selected through the generated client. The upsert below
// cannot be expressed there, so its `RETURNING` list stays SQL under the same
// field names and one mapper reads both.
const ACTIVE_CONFIG_SELECT = {
  organizationId: true,
  issuer: true,
  jwksUrl: true,
  publicKeysJwks: true,
  allowedAlgorithms: true,
  maxAssertionTtlSeconds: true,
  status: true,
  jwksCacheVersion: true,
} as const;

const STORED_CONFIG_SELECT = {
  ...ACTIVE_CONFIG_SELECT,
  updatedAt: true,
  revision: true,
} as const;

const INSERT_CONFIG_SQL = `
  INSERT INTO organization_identity_configs (
    organization_id, issuer, jwks_url, public_keys_jwks,
    allowed_algorithms, max_assertion_ttl_seconds, status, issuer_claimed
  ) VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6, COALESCE($7::text, 'active'), $8::boolean)
`;

// A create-only write (`If-None-Match: *`) never updates: an existing row,
// whoever wrote it, leaves nothing returned.
const INSERT_CONFIG_IF_ABSENT_SQL = `${INSERT_CONFIG_SQL}
  ON CONFLICT (organization_id) DO NOTHING
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

// Locks the row for the rest of the transaction, so the operator CLI cannot
// change it between the comparison and the write.
const SELECT_CONFIG_REVISION_FOR_UPDATE_SQL = `
  SELECT revision FROM organization_identity_configs
  WHERE organization_id = $1
  FOR UPDATE
`;

// The columns compared below are the ones trigger
// `organization_identity_configs_bump_revision` (migration 0056) raises the
// revision for. An omitted status preserves the operator's choice on owner saves.
const INSERT_OR_UPDATE_CONFIG_SQL = `${INSERT_CONFIG_SQL}
  ON CONFLICT (organization_id) DO UPDATE SET
    issuer = EXCLUDED.issuer,
    jwks_url = EXCLUDED.jwks_url,
    public_keys_jwks = EXCLUDED.public_keys_jwks,
    allowed_algorithms = EXCLUDED.allowed_algorithms,
    max_assertion_ttl_seconds = EXCLUDED.max_assertion_ttl_seconds,
    status = COALESCE($7::text, organization_identity_configs.status),
    issuer_claimed = CASE WHEN $8::boolean THEN true ELSE organization_identity_configs.issuer_claimed END,
    jwks_cache_version = organization_identity_configs.jwks_cache_version + 1
  WHERE (
    organization_identity_configs.issuer,
    organization_identity_configs.jwks_url,
    organization_identity_configs.public_keys_jwks,
    organization_identity_configs.allowed_algorithms,
    organization_identity_configs.max_assertion_ttl_seconds,
    organization_identity_configs.status,
    organization_identity_configs.issuer_claimed
  ) IS DISTINCT FROM (
    EXCLUDED.issuer,
    EXCLUDED.jwks_url,
    EXCLUDED.public_keys_jwks,
    EXCLUDED.allowed_algorithms,
    EXCLUDED.max_assertion_ttl_seconds,
    COALESCE($7::text, organization_identity_configs.status),
    CASE WHEN $8::boolean THEN true ELSE organization_identity_configs.issuer_claimed END
  )
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

// An identical save still invalidates remote JWKS, so fence Redis replays durably.
const ADVANCE_UNCHANGED_JWKS_CACHE_VERSION_SQL = `
  UPDATE organization_identity_configs
  SET jwks_cache_version = jwks_cache_version + 1
  WHERE organization_id = $1
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

/**
 * The database holds a `bigint` (`jwks_cache_version`, `revision`); the
 * application port holds its digits. The conversion happens here so no
 * application code has to know which one it is looking at, and no value is
 * rounded on the way.
 */
function bigintDigitsValue(value: unknown): string | undefined {
  if (typeof value === 'bigint' && value > 0n) {
    return value.toString();
  }
  return typeof value === 'string' && /^[1-9]\d*$/.test(value)
    ? value
    : undefined;
}

function algorithmArrayValue(
  record: Record<string, unknown>,
  key: string,
): readonly IdentityConfigAlgorithm[] | undefined {
  const value = record[key];
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }

  const candidates: readonly unknown[] = value;
  const algorithms: IdentityConfigAlgorithm[] = [];
  for (const candidate of candidates) {
    if (
      candidate !== IDENTITY_CONFIG_ALGORITHMS[0] &&
      candidate !== IDENTITY_CONFIG_ALGORITHMS[1]
    ) {
      return undefined;
    }
    if (algorithms.includes(candidate)) {
      return undefined;
    }
    algorithms.push(candidate);
  }

  return algorithms;
}

function positiveTtlValue(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 3_600
    ? value
    : undefined;
}

export function identityConfigFromRow(
  value: unknown,
): OrganizationIdentityConfig | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const organizationId = stringValue(value, 'organizationId');
  const jwksCacheVersion = bigintDigitsValue(value['jwksCacheVersion']);
  const issuer = stringValue(value, 'issuer');
  const jwksUrl = nullableStringValue(value, 'jwksUrl');
  const rawPublicKeys = value['publicKeysJwks'];
  const publicKeysJwks =
    rawPublicKeys === null ? null : parsePublicJsonWebKeySet(rawPublicKeys);
  const allowedAlgorithms = algorithmArrayValue(value, 'allowedAlgorithms');
  const maxAssertionTtlSeconds = positiveTtlValue(
    value,
    'maxAssertionTtlSeconds',
  );
  const status = oneOf<IdentityConfigStatus>(value, 'status', [
    'active',
    'disabled',
  ]);

  if (
    organizationId === undefined ||
    jwksCacheVersion === undefined ||
    issuer === undefined ||
    jwksUrl === undefined ||
    (jwksUrl !== null && !isSafeJwksUrl(jwksUrl)) ||
    publicKeysJwks === undefined ||
    (jwksUrl === null && publicKeysJwks === null) ||
    allowedAlgorithms === undefined ||
    maxAssertionTtlSeconds === undefined ||
    status === undefined
  ) {
    return undefined;
  }

  return {
    organizationId,
    jwksCacheVersion,
    issuer,
    jwksUrl,
    publicKeysJwks,
    allowedAlgorithms,
    maxAssertionTtlSeconds,
    status,
  };
}

export function storedIdentityConfigFromRow(
  value: unknown,
): StoredOrganizationIdentityConfig | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const config = identityConfigFromRow(value);
  const updatedAt = dateValue(value, 'updatedAt');
  const revision = bigintDigitsValue(value['revision']);
  return config === undefined || updatedAt == null || revision === undefined
    ? undefined
    : { ...config, updatedAt, revision };
}

export class PostgresOrganizationIdentityConfigRepository
  implements OrganizationIdentityConfigRepositoryPort
{
  constructor(
    private readonly client: IdentityRepositoryClient,
    private readonly readClient: IdentityRepositoryClient = client,
  ) {}

  async findActiveByOrganizationId(
    organizationId: string,
  ): Promise<OrganizationIdentityConfig | null> {
    const first = await this.firstRow(organizationId, 'active');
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
    const first = await this.firstRow(organizationId, null);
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
    organizationId: string,
    status: IdentityConfigStatus | null,
  ) {
    if (organizationId.trim().length === 0) {
      throw identityStoreError('Identity organization id is invalid');
    }

    try {
      return await identityTransaction(
        this.readClient,
        organizationId,
        async (transaction) => {
          const first = await transaction.organizationIdentityConfig.findFirst({
            where:
              status === null ? { organizationId } : { organizationId, status },
            select:
              status === null ? STORED_CONFIG_SELECT : ACTIVE_CONFIG_SELECT,
          });
          return first ?? undefined;
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}

export async function saveIdentityConfigChange(
  transaction: Parameters<typeof identityRows>[0],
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
      (await identityRows(transaction, SELECT_CONFIG_REVISION_FOR_UPDATE_SQL, [
        input.organizationId,
      ])) as readonly IdentityConfigRow[]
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
function isIssuerConflict(error: unknown): boolean {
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
