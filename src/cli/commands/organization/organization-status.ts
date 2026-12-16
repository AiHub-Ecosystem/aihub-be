import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { purgeApiKeyCache } from '@/cli/clients/runtime/cli-redis';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { reportOperatorRedisFailure } from '@/cli/shared/operator-redis-failure';
import {
  type OrganizationStatus,
  type OrganizationStatusPort,
  type SetOrganizationStatusResult,
} from '@/modules/identity/organizations/application/organization-status.port';
import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import type { OperatorRedisFailurePort } from '@/modules/identity/shared/application/operator-redis-failure.port';

export interface OrganizationStatusCliInput {
  readonly databaseUrl: string;
  readonly redisUrl: string | undefined;
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly status: OrganizationStatus;
  readonly repository?: OrganizationStatusPort;
  readonly purge?: (keyHashes: readonly string[]) => Promise<void>;
  readonly recordRedisFailure?: OperatorRedisFailurePort['recordFailure'];
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type OrganizationStatusCliOutcome = SetOrganizationStatusResult['kind'];

const CACHE_CEILING =
  'its API keys may keep their previous status for up to 60 seconds';

/**
 * One-shot connection settings, as `key:revoke` uses: lazy connect with an
 * explicit `connect()` so the delete is not issued before the socket is ready,
 * and timeouts loose enough for a workstation reaching Redis through a tunnel.
 */
/**
 * Suspends or restores an Organization as an operator (ADR-0044). The status
 * and its audit event commit first; the cache purge follows and its failure is
 * reported, never allowed to read as the act itself failing.
 */
export async function runOrganizationStatusCommand(
  input: OrganizationStatusCliInput,
): Promise<OrganizationStatusCliOutcome> {
  const emit = input.emit ?? console.log;
  let repository = input.repository;
  if (repository === undefined) {
    const identityClient = await createOperatorIdentityClient(
      input.databaseUrl,
    );
    repository = new PostgresOrganizationStatusRepository(
      identityClient,
      async () => await identityClient.close(),
    );
  }
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.setOrganizationStatus({
        organizationId: input.organizationId,
        actorUsername: input.actorUsername,
        status: input.status,
        requestId,
        occurredAt,
      }),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  // Named separately so an operator can tell a mistyped `--org` from a
  // mistyped `--actor`; the process still exits as a usage error.
  if (result.kind === 'organization_not_found') {
    emit(`Organization ${input.organizationId} was not found.`);
    return result.kind;
  }
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }

  const verb = input.status === 'suspended' ? 'Suspended' : 'Restored';
  emit(
    result.kind === 'changed'
      ? `${verb} ${input.organizationId}; recorded as ${requestId}.`
      : `${input.organizationId} is already ${input.status}; nothing was recorded.`,
  );

  // Purged on a repeat too: rerunning is how an operator closes a window a
  // failed purge left open.
  const redisUrl = input.redisUrl?.trim() ?? '';
  if (redisUrl.length === 0) {
    emit(
      `REDIS_URL is unset, so the identity cache was not purged; ${CACHE_CEILING}.`,
    );
    return result.kind;
  }
  const purge =
    input.purge ?? (async (hashes) => purgeApiKeyCache(redisUrl, hashes));
  try {
    await purge(result.keyHashes);
    emit(`Purged the identity cache of ${result.keyHashes.length} API keys.`);
  } catch {
    await reportOperatorRedisFailure(
      input.databaseUrl,
      input.status === 'suspended'
        ? 'api_key_cache_invalidation_suspension'
        : 'api_key_cache',
      emit,
      input.recordRedisFailure,
    );
    emit(`The identity cache was not purged; ${CACHE_CEILING}.`);
  }

  return result.kind;
}
