import { isRecord } from '@/common/is-record';
import type {
  ApiKeyRecord,
  DurableApiKeyStatus,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
import {
  booleanValue,
  dateValue,
  nullableNonNegativeIntegerValue,
  oneOf,
  positiveIntegerValue,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
/**
 * The row a lookup returns is whatever PostgreSQL and the driver produced, so
 * every durable value is still read through a check rather than trusted. The
 * projection names match these keys, which is the only thing the two share.
 */
export function apiKeyRecordFromRow(value: unknown): ApiKeyRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const organizationId = stringValue(value, 'organizationId');
  const apiKeyId = stringValue(value, 'apiKeyId');
  const trialUserId = stringValue(value, 'trialUserId');
  const organizationStatus = oneOf<OrganizationStatus>(
    value,
    'organizationStatus',
    ['active', 'suspended'],
  );
  const status = oneOf<DurableApiKeyStatus>(value, 'status', [
    'active',
    'revoked',
  ]);
  const scopes = stringArrayValue(value, 'scopes');
  const entitlements = stringArrayValue(value, 'entitlements');
  const allowedEnvironments = stringArrayValue(value, 'allowedEnvironments');
  const expiresAt = dateValue(value, 'expiresAt');
  const rateLimitRpm = positiveIntegerValue(value, 'rateLimitRpm');
  const maxConcurrent = positiveIntegerValue(value, 'maxConcurrent');
  const monthlyRequestQuota = nullableNonNegativeIntegerValue(
    value,
    'monthlyRequestQuota',
  );
  const hardStopOnQuota = booleanValue(value, 'hardStopOnQuota');

  if (
    organizationId === undefined ||
    apiKeyId === undefined ||
    (value['trialUserId'] != null &&
      (trialUserId === undefined || expiresAt == null)) ||
    organizationStatus === undefined ||
    status === undefined ||
    scopes === undefined ||
    entitlements === undefined ||
    allowedEnvironments === undefined ||
    expiresAt === undefined ||
    rateLimitRpm === undefined ||
    maxConcurrent === undefined ||
    monthlyRequestQuota === undefined ||
    hardStopOnQuota === undefined
  ) {
    return undefined;
  }

  return {
    organizationId,
    apiKeyId,
    ...(trialUserId === undefined ? {} : { trialUserId }),
    organizationStatus,
    status,
    scopes,
    entitlements,
    allowedEnvironments,
    expiresAt: expiresAt ?? null,
    rateLimitRpm,
    maxConcurrent,
    monthlyRequestQuota,
    hardStopOnQuota,
  };
}
