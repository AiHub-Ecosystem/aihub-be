import { isRecord } from '@/common/is-record';
import type {
  OrganizationIdentityConfig,
  StoredOrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  IDENTITY_CONFIG_ALGORITHMS,
  type IdentityConfigAlgorithm,
  type IdentityConfigStatus,
  isSafeJwksUrl,
  parsePublicJsonWebKeySet,
} from '@/modules/identity/shared/domain/organization-identity-config';
import {
  dateValue,
  nullableStringValue,
  oneOf,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import type { RawRowCodecs } from '@/modules/persistence/persistence.module';

export const STORED_IDENTITY_CONFIG_ROW_CODECS = {
  organizationId: 'pg/text@1',
  issuer: 'pg/text@1',
  jwksUrl: { codecId: 'pg/text@1', nullable: true },
  publicKeysJwks: { codecId: 'pg/jsonb@1', nullable: true },
  allowedAlgorithms: 'pg/jsonb@1',
  maxAssertionTtlSeconds: 'pg/int4@1',
  status: 'pg/text@1',
  jwksCacheVersion: 'pg/int8@1',
  updatedAt: 'pg/timestamptz-date@1',
  revision: 'pg/int8@1',
} satisfies RawRowCodecs;

/**
 * The database holds a `bigint` (`jwks_cache_version`, `revision`); the
 * application port holds its digits. The conversion happens here so no
 * application code has to know which one it is looking at, and no value is
 * rounded on the way.
 */
export function bigintDigitsValue(value: unknown): string | undefined {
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
