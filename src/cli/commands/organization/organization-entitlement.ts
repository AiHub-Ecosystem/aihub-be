import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { supportedOrganizationEntitlements } from '@/cli/shared/organization-entitlements';
import { purgeOrganizationKeyCache } from '@/cli/shared/purge-organization-key-cache';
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
  const supportedEntitlements = supportedOrganizationEntitlements();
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
    async ({ requestId, occurredAt }) =>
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
  await purgeOrganizationKeyCache({
    databaseUrl: input.databaseUrl,
    redisUrl: input.redisUrl,
    keyHashes: result.keyHashes,
    emit,
    purge: input.purge,
    recordRedisFailure: input.recordRedisFailure,
  });
  return result.kind;
}
