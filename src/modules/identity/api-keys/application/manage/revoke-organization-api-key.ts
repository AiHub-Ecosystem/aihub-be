import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';

import type { ApiKeyCachePort } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  type OrganizationApiKeyView,
  organizationApiKeyView,
} from '@/modules/identity/api-keys/application/organization-api-key-view';
import type { OrganizationApiKeyPort } from '@/modules/identity/api-keys/application/organization-api-key.port';
import {
  ORGANIZATION_API_KEY_ADMISSION,
  admitOrganizationApiKey,
} from '@/modules/identity/membership/application/organization-admission';
import { forbidden } from '@/modules/identity/membership/application/organization-membership.authorization';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';

export interface RevokeOrganizationApiKeyCommand {
  readonly context: RequestContext;
  readonly userId: string;
  readonly organizationId: string;
  readonly apiKeyId: string;
}

/**
 * Withdraws one Organization API key, keeping its durable row.
 *
 * State-idempotent: a key already withdrawn is reported as withdrawn rather
 * than as a conflict. Revocation is run during incident response, often twice
 * and often by a retrying script, and a second attempt has found its goal
 * already met.
 */
export class RevokeOrganizationApiKey {
  constructor(
    private readonly membership: Pick<
      OrganizationMembershipPort,
      'resolveMembership'
    >,
    private readonly apiKeys: Pick<OrganizationApiKeyPort, 'revokeApiKey'>,
    private readonly cache: Pick<ApiKeyCachePort, 'delete'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async revoke(
    input: RevokeOrganizationApiKeyCommand,
  ): Promise<OrganizationApiKeyView> {
    const admission = await admitOrganizationApiKey(this.membership, {
      context: input.context,
      userId: input.userId,
      organizationId: input.organizationId,
      surface: 'api_key_revoke',
    });
    if (!admission.admitted) {
      throw admission.refusal;
    }

    const now = this.now();
    const result = await this.apiKeys.revokeApiKey({
      context: input.context,
      organizationId: input.organizationId,
      actorUserId: input.userId,
      apiKeyId: input.apiKeyId,
      now,
    });

    if (result.kind === 'key_not_found') {
      // An unknown key and another tenant's key are deliberately one outcome.
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'API key was not found',
        retryable: false,
      });
    }
    if (result.kind === 'organization_unavailable') {
      throw forbidden(ORGANIZATION_API_KEY_ADMISSION.api_key_revoke.refusal);
    }
    if (result.kind === 'caller_not_authorized') {
      // The caller lost the authority this act needs while it waited for its
      // locks. Nothing was withdrawn, and the refusal matches a fresh request.
      throw forbidden(ORGANIZATION_API_KEY_ADMISSION.api_key_revoke.refusal);
    }

    // Purged on the repeat request too, not only when this call changed
    // something: an earlier purge can have failed without telling anyone, and
    // running the withdrawal again is the only way an operator can close the
    // window it left open. Its failure must not fail work already committed.
    await this.cache
      .delete(result.keyHash, 'api_key_cache_invalidation_revoke')
      .catch(() => undefined);

    return organizationApiKeyView(result.key, now);
  }
}
