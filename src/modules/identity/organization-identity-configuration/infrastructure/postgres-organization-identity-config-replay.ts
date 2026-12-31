import { isRecord } from '@/common/is-record';
import { prepareIdentityConfigChange } from '@/modules/identity/organization-identity-configuration/application/prepare-identity-config-change';
import type {
  IdentityConfigAlgorithm,
  IdentityConfigStatus,
  PublicJsonWebKeySet,
} from '@/modules/identity/shared/domain/organization-identity-config';
import { invalidIdentityData } from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import { LOCK_ORGANIZATION_FOR_MUTATION_SQL } from '@/modules/identity/shared/infrastructure/postgres/organization-mutation-sql';
import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  type OrganizationTransactionClient,
  param,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';
import {
  STORED_IDENTITY_CONFIG_ROW_CODECS,
  storedIdentityConfigFromRow,
} from './postgres-organization-identity-config-mapping';
import { STORED_CONFIG_COLUMNS_SQL } from './postgres-organization-identity-config-sql';

// Replacing avoids the +1-only trigger; the margin covers cache bumps from identical saves with no journal row.
export const IDENTITY_CONFIG_REPLAY_VERSION_MARGIN = 1_000_000n;

export const REPLACE_IDENTITY_CONFIG_REPLAY_SQL = `
  INSERT INTO organization_identity_configs (
    organization_id, issuer, jwks_url, public_keys_jwks,
    allowed_algorithms, max_assertion_ttl_seconds, status, created_at,
    updated_at, jwks_cache_version, revision, issuer_claimed
  ) VALUES (
    $1, $2, $3, $4::jsonb, $5::text[], $6, $7,
    COALESCE($8::timestamptz, clock_timestamp()), clock_timestamp(),
    GREATEST($11::bigint, $12::bigint) + ${IDENTITY_CONFIG_REPLAY_VERSION_MARGIN}::bigint,
    GREATEST($9::bigint, $10::bigint) + ${IDENTITY_CONFIG_REPLAY_VERSION_MARGIN}::bigint, $13::boolean
  )
  RETURNING ${STORED_CONFIG_COLUMNS_SQL}
`;

const SELECT_IDENTITY_CONFIG_SQL = `
  SELECT ${STORED_CONFIG_COLUMNS_SQL},
         issuer_claimed AS "issuerClaimed", created_at AS "createdAt"
  FROM organization_identity_configs
  WHERE organization_id = $1
  FOR UPDATE
`;
const DELETE_IDENTITY_CONFIG_SQL =
  'DELETE FROM organization_identity_configs WHERE organization_id = $1';

const REPLAY_CONFIG_ROW_CODECS = {
  ...STORED_IDENTITY_CONFIG_ROW_CODECS,
  issuerClaimed: 'pg/bool@1',
  createdAt: 'pg/timestamptz-date@1',
} as const;

interface ReplayConfigRow {
  readonly config: NonNullable<ReturnType<typeof storedIdentityConfigFromRow>>;
  readonly createdAt: Date;
  readonly issuerClaimed: boolean;
}

interface ReplayConfigValues {
  readonly organizationId: string;
  readonly issuer: string;
  readonly jwksUrl: string | null;
  readonly publicKeysJwks: PublicJsonWebKeySet | null;
  readonly allowedAlgorithms: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds: number;
  readonly status: IdentityConfigStatus;
  readonly issuerClaimed: boolean;
}

export type IdentityConfigReplayResult =
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'changed'; readonly freedIssuer?: string }
  | { readonly outcome: 'already_satisfied' }
  | { readonly outcome: 'invalid_configuration' }
  | { readonly outcome: 'subject_mismatch' };

function replayConfigRow(value: unknown): ReplayConfigRow | undefined {
  if (!isRecord(value)) return undefined;
  const config = storedIdentityConfigFromRow(value);
  const createdAt = value['createdAt'];
  const issuerClaimed = value['issuerClaimed'];
  if (
    config === undefined ||
    !(createdAt instanceof Date) ||
    typeof issuerClaimed !== 'boolean'
  )
    return undefined;
  return { config, createdAt, issuerClaimed };
}

async function lockOrganization(
  transaction: OrganizationTransactionClient,
  organizationId: string,
): Promise<boolean> {
  return (
    (
      await identityRows(
        transaction,
        LOCK_ORGANIZATION_FOR_MUTATION_SQL,
        [organizationId],
        { id: 'pg/text@1', status: 'pg/text@1' },
      )
    ).length > 0
  );
}

async function readConfig(
  transaction: OrganizationTransactionClient,
  organizationId: string,
): Promise<ReplayConfigRow | undefined> {
  const [row] = await identityRows(
    transaction,
    SELECT_IDENTITY_CONFIG_SQL,
    [organizationId],
    REPLAY_CONFIG_ROW_CODECS,
  );
  if (row === undefined) return undefined;
  const mapped = replayConfigRow(row);
  if (mapped === undefined) throw invalidIdentityData();
  return mapped;
}

async function replaceConfig(
  transaction: OrganizationTransactionClient,
  current: ReplayConfigRow | undefined,
  values: ReplayConfigValues,
  journaledRevision: string,
  journaledJwksCacheVersion: string,
): Promise<NonNullable<ReturnType<typeof storedIdentityConfigFromRow>>> {
  await identityRows(transaction, DELETE_IDENTITY_CONFIG_SQL, [
    values.organizationId,
  ]);
  const result = await identityRows(
    transaction,
    REPLACE_IDENTITY_CONFIG_REPLAY_SQL,
    [
      values.organizationId,
      values.issuer,
      values.jwksUrl ?? param(null, { codecId: 'pg/text@1' }),
      values.publicKeysJwks === null
        ? param(null, { codecId: 'pg/jsonb@1' })
        : JSON.stringify(values.publicKeysJwks),
      [...values.allowedAlgorithms],
      values.maxAssertionTtlSeconds,
      values.status,
      current?.createdAt ?? param(null, { codecId: 'pg/timestamptz-date@1' }),
      journaledRevision,
      current?.config.revision ?? '0',
      journaledJwksCacheVersion,
      current?.config.jwksCacheVersion ?? '0',
      values.issuerClaimed,
    ],
    STORED_IDENTITY_CONFIG_ROW_CODECS,
  );
  const [row] = result;
  const config = storedIdentityConfigFromRow(row);
  if (config === undefined) throw invalidIdentityData();
  return config;
}

function stamp(
  organizationId: string,
  actorUserAccountId: string,
  entryId: string,
  recordedAt: string,
) {
  return auditStamp(
    { context: { requestId: `restore_${entryId}` }, organizationId },
    actorUserAccountId,
    new Date(),
    'self_declared_operator',
    { entryId, recordedAt },
  );
}

export async function replayIdentityConfigSetInTransaction(
  transaction: OrganizationTransactionClient,
  input: {
    readonly organizationId: string;
    readonly actorUserAccountId: string;
    readonly entryId: string;
    readonly recordedAt: string;
    readonly issuer: string;
    readonly jwksUrl: string | null;
    readonly publicKeysJwks: unknown;
    readonly allowedAlgorithms: readonly IdentityConfigAlgorithm[];
    readonly maxAssertionTtlSeconds: number;
    readonly status: IdentityConfigStatus;
    readonly revision: string;
    readonly jwksCacheVersion: string;
  },
): Promise<IdentityConfigReplayResult> {
  if (!(await lockOrganization(transaction, input.organizationId)))
    return { outcome: 'absent' };
  const current = await readConfig(transaction, input.organizationId);
  let prepared: Awaited<ReturnType<typeof prepareIdentityConfigChange>>;
  try {
    prepared = await prepareIdentityConfigChange(
      {
        organizationId: input.organizationId,
        issuer: input.issuer,
        jwksUrl: input.jwksUrl,
        publicKeysJwks: input.publicKeysJwks,
        allowedAlgorithms: input.allowedAlgorithms,
        maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
        allowInlineKeys: true,
      },
      // The saved journal config was validated on write; recovery must not fetch a Customer URL.
      { validateRemote: async () => ({ keys: [] }) },
    );
  } catch {
    if (input.status !== 'disabled')
      return { outcome: 'invalid_configuration' };
    if (current === undefined) return { outcome: 'absent' };
    prepared = {
      ...current.config,
      sourceKind: current.config.jwksUrl === null ? 'inline' : 'url',
      keyThumbprints: [],
    };
  }
  const written = await replaceConfig(
    transaction,
    current,
    {
      organizationId: input.organizationId,
      issuer: prepared.issuer,
      jwksUrl: prepared.jwksUrl,
      publicKeysJwks: prepared.publicKeysJwks,
      allowedAlgorithms: prepared.allowedAlgorithms,
      maxAssertionTtlSeconds: prepared.maxAssertionTtlSeconds,
      status: input.status,
      issuerClaimed: true,
    },
    input.revision,
    input.jwksCacheVersion,
  );
  const audit = stamp(
    input.organizationId,
    input.actorUserAccountId,
    input.entryId,
    input.recordedAt,
  );
  await recordOrganizationAuditEvent(transaction, audit, {
    action: 'organization.identity_config_set',
    organizationId: input.organizationId,
    issuer: prepared.issuer,
    sourceKind: prepared.sourceKind,
    keyThumbprints: prepared.keyThumbprints,
  });
  if (written.jwksCacheVersion === undefined) throw invalidIdentityData();
  await recordSecurityJournalEntry(transaction, {
    act: 'organization.identity_config_set',
    organizationId: input.organizationId,
    state: {
      issuer: written.issuer,
      jwksUrl: written.jwksUrl,
      publicKeysJwks: written.publicKeysJwks,
      allowedAlgorithms: written.allowedAlgorithms,
      maxAssertionTtlSeconds: written.maxAssertionTtlSeconds,
      status: written.status,
      revision: written.revision,
      jwksCacheVersion: written.jwksCacheVersion,
    },
  });
  return {
    outcome: 'changed',
    ...(current !== undefined &&
    current.issuerClaimed &&
    current.config.issuer !== written.issuer
      ? { freedIssuer: current.config.issuer }
      : {}),
  };
}

export async function replayIdentityIssuerReleaseInTransaction(
  transaction: OrganizationTransactionClient,
  input: {
    readonly organizationId: string;
    readonly actorUserAccountId: string;
    readonly entryId: string;
    readonly recordedAt: string;
    readonly issuer: string;
    readonly revision: string;
    readonly jwksCacheVersion: string;
  },
): Promise<IdentityConfigReplayResult> {
  if (!(await lockOrganization(transaction, input.organizationId)))
    return { outcome: 'absent' };
  const current = await readConfig(transaction, input.organizationId);
  if (current === undefined) return { outcome: 'absent' };
  if (current.config.issuer !== input.issuer)
    return { outcome: 'subject_mismatch' };
  const alreadyReleased =
    current.config.status === 'disabled' && !current.issuerClaimed;
  const written = await replaceConfig(
    transaction,
    current,
    {
      organizationId: input.organizationId,
      issuer: current.config.issuer,
      jwksUrl: current.config.jwksUrl,
      publicKeysJwks: current.config.publicKeysJwks,
      allowedAlgorithms: current.config.allowedAlgorithms,
      maxAssertionTtlSeconds: current.config.maxAssertionTtlSeconds,
      status: 'disabled',
      issuerClaimed: false,
    },
    input.revision,
    input.jwksCacheVersion,
  );
  if (alreadyReleased) return { outcome: 'already_satisfied' };
  await recordOrganizationAuditEvent(
    transaction,
    stamp(
      input.organizationId,
      input.actorUserAccountId,
      input.entryId,
      input.recordedAt,
    ),
    {
      action: 'organization.identity_issuer_released',
      organizationId: input.organizationId,
      issuer: written.issuer,
    },
  );
  if (written.jwksCacheVersion === undefined) throw invalidIdentityData();
  await recordSecurityJournalEntry(transaction, {
    act: 'organization.identity_issuer_released',
    organizationId: input.organizationId,
    state: {
      issuer: written.issuer,
      revision: written.revision,
      jwksCacheVersion: written.jwksCacheVersion,
    },
  });
  return {
    outcome: 'changed',
    ...(current.issuerClaimed ? { freedIssuer: current.config.issuer } : {}),
  };
}
