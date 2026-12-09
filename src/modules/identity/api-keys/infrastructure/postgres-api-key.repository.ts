import {
  API_KEY_LAST_USED_THROTTLE_MS,
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type DurableApiKeyStatus,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';

import { isRecord } from '@/common/is-record';
import {
  booleanValue,
  dateValue,
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  nullableNonNegativeIntegerValue,
  oneOf,
  positiveIntegerValue,
  stringArrayValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

type ApiKeyLookupRow = Record<string, unknown>;

export const API_KEY_LOOKUP_SQL = `
  SELECT
    api_key.organization_id AS "organizationId",
    api_key.id AS "apiKeyId",
    api_key.trial_user_id AS "trialUserId",
    organization.status AS "organizationStatus",
    api_key.status AS status,
    api_key.scopes AS scopes,
    organization.entitlements AS entitlements,
    api_key.allowed_environments AS "allowedEnvironments",
    api_key.expires_at AS "expiresAt",
    organization.rate_limit_rpm AS "rateLimitRpm",
    organization.max_concurrent AS "maxConcurrent",
    organization.monthly_request_quota AS "monthlyRequestQuota",
    organization.hard_stop_on_quota AS "hardStopOnQuota"
  FROM api_keys AS api_key
  INNER JOIN organizations AS organization
    ON organization.id = api_key.organization_id
  WHERE api_key.key_hash = $1
  LIMIT 1
`;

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

export class PostgresApiKeyRepository implements ApiKeyRepositoryPort {
  constructor(
    private readonly readClient: IdentityRepositoryClient,
    private readonly writeClient: IdentityRepositoryClient,
  ) {}

  async findByHash(hashHex: string): Promise<ApiKeyRecord | null> {
    if (!/^[0-9a-f]{64}$/.test(hashHex)) {
      throw identityStoreError('Identity lookup hash is invalid');
    }

    const [first] = await this.lookup(hashHex);
    if (first === undefined) {
      return null;
    }

    const record = apiKeyRecordFromRow(first);
    if (record === undefined) {
      throw invalidIdentityData();
    }

    return record;
  }

  private async lookup(hashHex: string) {
    try {
      return (await identityRows(this.readClient, API_KEY_LOOKUP_SQL, [
        Buffer.from(hashHex, 'hex'),
      ])) as readonly ApiKeyLookupRow[];
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }

  async touchLastUsed(
    organizationId: string,
    apiKeyId: string,
    usedAt: Date,
  ): Promise<void> {
    try {
      const throttleCutoff = new Date(
        usedAt.getTime() - API_KEY_LAST_USED_THROTTLE_MS,
      );
      await identityTransaction(
        this.writeClient,
        organizationId,
        async (transaction) => {
          await transaction.apiKey.updateMany({
            where: {
              id: apiKeyId,
              organizationId,
              OR: [
                { lastUsedAt: null },
                { lastUsedAt: { lte: throttleCutoff } },
              ],
            },
            data: { lastUsedAt: usedAt },
          });
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}
