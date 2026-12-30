import {
  API_KEY_LAST_USED_THROTTLE_MS,
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { apiKeyRecordFromRow } from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-record-row';

import {
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

interface ApiKeyLookupRow {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly trialUserId: string | null;
  readonly organizationStatus: string;
  readonly status: string;
  readonly scopes: readonly string[];
  readonly entitlements: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly expiresAt: Date | null;
  readonly rateLimitRpm: number;
  readonly maxConcurrent: number;
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
}

export const API_KEY_LOOKUP_SQL = `
  SELECT
    api_key.organization_id AS "organizationId",
    api_key.id AS "apiKeyId",
    api_key.trial_user_id AS "trialUserId",
    organization.status AS "organizationStatus",
    api_key.status AS status,
    to_jsonb(api_key.scopes) AS scopes,
    to_jsonb(organization.entitlements) AS entitlements,
    to_jsonb(api_key.allowed_environments) AS "allowedEnvironments",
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
      return await identityRows<ApiKeyLookupRow>(
        this.readClient,
        API_KEY_LOOKUP_SQL,
        [Buffer.from(hashHex, 'hex')],
        {
          organizationId: 'pg/text@1',
          apiKeyId: 'pg/text@1',
          trialUserId: { codecId: 'pg/text@1', nullable: true },
          organizationStatus: 'pg/text@1',
          status: 'pg/text@1',
          scopes: 'pg/jsonb@1',
          entitlements: 'pg/jsonb@1',
          allowedEnvironments: 'pg/jsonb@1',
          expiresAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
          rateLimitRpm: 'pg/int4@1',
          maxConcurrent: 'pg/int4@1',
          monthlyRequestQuota: { codecId: 'pg/int4@1', nullable: true },
          hardStopOnQuota: 'pg/bool@1',
        },
      );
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
          await transaction.orm.public.ApiKey.where((key, { fns }) =>
            fns.and(
              key.id.eq(apiKeyId),
              key.organizationId.eq(organizationId),
              fns.or(
                key.lastUsedAt.eq(null),
                key.lastUsedAt.lte(throttleCutoff),
              ),
            ),
          ).updateAndCount({ lastUsedAt: usedAt });
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  }
}
