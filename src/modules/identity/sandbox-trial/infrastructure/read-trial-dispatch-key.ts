import { SANDBOX_TRIAL_SCOPE } from '@/modules/identity/api-keys/public/organization-api-key';
import type { TrialKeyReader } from '@/modules/identity/sandbox-trial/application/authorize-trial-dispatch';
import { identityStoreUnavailable } from '@/modules/identity/shared/infrastructure/identity-row';
import type { IdentityRepositoryClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { queryRawRows } from '@/modules/persistence/persistence.module';

export function readTrialDispatchKey(
  client: IdentityRepositoryClient,
): TrialKeyReader {
  return async (organizationId, apiKeyId, userId) => {
    try {
      const [key] = await queryRawRows<
        NonNullable<Awaited<ReturnType<TrialKeyReader>>>
      >(
        client,
        `SELECT api_key.status, api_key.expires_at AS "expiresAt",
                organization.status AS "organizationStatus",
                to_jsonb(organization.entitlements) AS entitlements,
                pg_is_in_recovery() AS "readFromStandby"
         FROM api_keys AS api_key
         JOIN organizations AS organization ON organization.id = api_key.organization_id
         WHERE api_key.id = $1
           AND api_key.organization_id = $2
           AND api_key.trial_user_id = $3
           AND $4 = ANY(api_key.scopes)`,
        [apiKeyId, organizationId, userId, SANDBOX_TRIAL_SCOPE],
        {
          status: 'pg/text@1',
          expiresAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
          organizationStatus: 'pg/text@1',
          entitlements: 'pg/jsonb@1',
          readFromStandby: 'pg/bool@1',
        },
      );
      return key;
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  };
}
