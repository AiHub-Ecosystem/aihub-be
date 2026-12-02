import { publishedEntitlements } from '@/catalog/operation-catalog';
import { purgeApiKeyCache } from '@/cli/clients/cli-redis';
import { createOperatorIdentityClient } from '@/cli/clients/operator-identity-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { reportOperatorRedisFailure } from '@/cli/shared/operator-redis-failure';
import { SANDBOX_STANDING_ENTITLEMENT } from '@/modules/gateway/public/sandbox-dispatch-budget';
import {} from '@/modules/identity/api-keys/application/api-key-authenticator.port';
import type {
  GrantOrganizationEntitlementResult,
  OrganizationEntitlementPort,
} from '@/modules/identity/organizations/application/organization-entitlement.port';
import { PostgresOrganizationEntitlementRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-entitlement.repository';
import type { OperatorRedisFailurePort } from '@/modules/identity/shared/application/operator-redis-failure.port';

export interface GrantOrganizationEntitlementCliInput {
  readonly databaseUrl: string;
  readonly redisUrl?: string;
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly entitlement: string;
  readonly repository?: OrganizationEntitlementPort;
  readonly purge?: (hashes: readonly string[]) => Promise<void>;
  readonly recordRedisFailure?: OperatorRedisFailurePort['recordFailure'];
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type GrantOrganizationEntitlementCliOutcome =
  | GrantOrganizationEntitlementResult['kind']
  | 'entitlement_invalid';

export async function runGrantOrganizationEntitlementCommand(
  input: GrantOrganizationEntitlementCliInput,
): Promise<GrantOrganizationEntitlementCliOutcome> {
  const emit = input.emit ?? console.log;
  const supportedEntitlements = [
    ...publishedEntitlements(),
    SANDBOX_STANDING_ENTITLEMENT,
  ];
  if (!supportedEntitlements.includes(input.entitlement)) {
    emit(
      `Unknown entitlement ${input.entitlement}; supported: ${supportedEntitlements.join(', ')}.`,
    );
    return 'entitlement_invalid';
  }
  const repository =
    input.repository ??
    new PostgresOrganizationEntitlementRepository(
      await createOperatorIdentityClient(input.databaseUrl),
    );
  const { result, context } = await runOperatorCommand(
    repository,
    input.now,
    ({ requestId, occurredAt }) =>
      repository.grantEntitlement({
        organizationId: input.organizationId,
        actorUsername: input.actorUsername,
        entitlement: input.entitlement,
        requestId,
        occurredAt,
      }),
  );
  if (result.kind === 'organization_not_found') {
    emit(`Organization ${input.organizationId} was not found.`);
    return result.kind;
  }
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }
  emit(
    result.kind === 'granted'
      ? `Granted ${input.entitlement} to ${input.organizationId}; recorded as ${context.requestId}.`
      : `${input.organizationId} already has ${input.entitlement}; nothing was recorded.`,
  );
  const redisUrl = input.redisUrl?.trim() ?? '';
  if (!redisUrl) {
    emit(
      'REDIS_URL is unset, so API key identity cache was not purged; changes may take up to 60 seconds to take effect.',
    );
    return result.kind;
  }
  try {
    await (input.purge ?? ((hashes) => purgeApiKeyCache(redisUrl, hashes)))(
      result.keyHashes,
    );
    emit(`Purged the identity cache of ${result.keyHashes.length} API keys.`);
  } catch {
    await reportOperatorRedisFailure(
      input.databaseUrl,
      'api_key_cache',
      emit,
      input.recordRedisFailure,
    );
    emit(
      'The API key identity cache was not purged; changes may take up to 60 seconds to take effect.',
    );
  }
  return result.kind;
}
