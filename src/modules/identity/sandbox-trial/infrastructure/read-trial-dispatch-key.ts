import { SANDBOX_TRIAL_SCOPE } from '@/modules/identity/api-keys/public/organization-api-key';
import type { TrialKeyReader } from '@/modules/identity/sandbox-trial/application/authorize-trial-dispatch';
import { identityStoreUnavailable } from '@/modules/identity/shared/infrastructure/identity-row';
import type { IdentityRepositoryClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

export function readTrialDispatchKey(
  client: IdentityRepositoryClient,
): TrialKeyReader {
  return async (organizationId, apiKeyId, userId) => {
    try {
      const [key] = await client.$queryRaw<
        NonNullable<Awaited<ReturnType<TrialKeyReader>>>[]
      >`
        SELECT api_key.status, api_key.expires_at AS "expiresAt",
               organization.status AS "organizationStatus",
               organization.entitlements,
               pg_is_in_recovery() AS "readFromStandby"
        FROM api_keys AS api_key
        JOIN organizations AS organization ON organization.id = api_key.organization_id
        WHERE api_key.id = ${apiKeyId}
          AND api_key.organization_id = ${organizationId}
          AND api_key.trial_user_id = ${userId}
          AND ${SANDBOX_TRIAL_SCOPE} = ANY(api_key.scopes)
      `;
      return key;
    } catch (error) {
      throw identityStoreUnavailable(error);
    }
  };
}
