import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import { ulid } from 'ulid';

import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { purgeApiKeyCache } from '@/cli/clients/runtime/cli-redis';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { reportOperatorRedisFailure } from '@/cli/shared/operator-redis-failure';
import type {
  CreateOperatorApiKeyResult,
  OperatorApiKeyPort,
  RevokeOperatorApiKeyResult,
} from '@/modules/identity/api-keys/application/operator-api-key.port';
import { PostgresOperatorApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-operator-api-key.repository';
import {
  type GeneratedApiKey,
  generateApiKey,
} from '@/modules/identity/public/api-key-generator';
import type { OperatorRedisFailurePort } from '@/modules/identity/shared/application/operator-redis-failure.port';

export interface CreateOperatorApiKeyCliInput {
  readonly databaseUrl: string;
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly environment: AihubEnvironment;
  /** Injected by specs so the minted credential is deterministic. */
  readonly generate?: (
    id: string,
    environment?: AihubEnvironment,
  ) => GeneratedApiKey;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly internal?: boolean;
  readonly repository?: OperatorApiKeyPort;
  /** The raw key, on stdout: `demo-bootstrap` captures it from there. */
  readonly print?: (line: string) => void;
  /** Everything else, on stderr, so stdout stays exactly the raw key. */
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export interface RevokeOperatorApiKeyCliInput {
  readonly databaseUrl: string;
  readonly redisUrl: string | undefined;
  readonly apiKeyId: string;
  readonly actorUsername: string;
  readonly repository?: OperatorApiKeyPort;
  readonly purge?: (keyHashes: readonly string[]) => Promise<void>;
  readonly recordRedisFailure?: OperatorRedisFailurePort['recordFailure'];
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type CreateOperatorApiKeyCliOutcome = CreateOperatorApiKeyResult['kind'];
export type RevokeOperatorApiKeyCliOutcome = RevokeOperatorApiKeyResult['kind'];

const CACHE_CEILING = 'the key may still be accepted for up to 60 seconds';

async function openRepository(
  databaseUrl: string,
  repository: OperatorApiKeyPort | undefined,
): Promise<OperatorApiKeyPort> {
  return (
    repository ??
    new PostgresOperatorApiKeyRepository(
      await createOperatorIdentityClient(databaseUrl),
    )
  );
}

/**
 * Issues an Organization API key as an operator. The key row and its
 * `api_key.created` event commit together; the raw key is printed only once
 * that has happened, and never persisted.
 */
export async function runCreateOperatorApiKeyCommand(
  input: CreateOperatorApiKeyCliInput,
): Promise<CreateOperatorApiKeyCliOutcome> {
  const print = input.print ?? console.log;
  const emit = input.emit ?? console.error;
  const repository = await openRepository(input.databaseUrl, input.repository);
  // The credential format is owned by Identity so the operator CLI and the
  // self-service endpoint cannot drift apart in prefix, entropy or hashing.
  const generated = (input.generate ?? generateApiKey)(
    `ak_${ulid()}`,
    input.environment,
  );
  const { result } = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.createApiKey({
        organizationId: input.organizationId,
        actorUsername: input.actorUsername,
        apiKeyId: generated.id,
        keyHash: generated.hash,
        keyPrefix: generated.prefix,
        name: input.name,
        scopes: input.scopes,
        allowedEnvironments: [input.environment],
        ...(input.internal === true ? { internal: true } : {}),
        requestId,
        occurredAt,
      }),
  );

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
  } else if (result.kind === 'organization_unavailable') {
    emit(
      `Organization ${input.organizationId} was not found or is not active.`,
    );
  } else {
    print(generated.raw);
  }
  return result.kind;
}

/**
 * Revokes one API key as an operator. The revocation and its
 * `api_key.revoked` event commit first; the cache purge follows and its failure
 * is reported, never allowed to read as the revocation failing.
 */
export async function runRevokeOperatorApiKeyCommand(
  input: RevokeOperatorApiKeyCliInput,
): Promise<RevokeOperatorApiKeyCliOutcome> {
  const emit = input.emit ?? console.error;
  const repository = await openRepository(input.databaseUrl, input.repository);
  const { result } = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.revokeApiKey({
        apiKeyId: input.apiKeyId,
        actorUsername: input.actorUsername,
        requestId,
        occurredAt,
      }),
  );

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }
  if (result.kind === 'key_not_found') {
    emit(`API key ${input.apiKeyId} was not found.`);
    return result.kind;
  }

  // Purged on a repeat too: rerunning is how an operator closes a window a
  // failed purge left open.
  const redisUrl = input.redisUrl?.trim() ?? '';
  if (redisUrl.length === 0) {
    emit(
      `Revoked ${input.apiKeyId}. REDIS_URL is unset, so the identity cache was not purged; ${CACHE_CEILING}.`,
    );
    return result.kind;
  }
  const purge =
    input.purge ?? (async (hashes) => purgeApiKeyCache(redisUrl, hashes));
  try {
    await purge([result.keyHash]);
    emit(`Revoked ${input.apiKeyId} and purged its identity cache entry.`);
  } catch {
    await reportOperatorRedisFailure(
      input.databaseUrl,
      'api_key_cache_invalidation_revoke',
      emit,
      input.recordRedisFailure,
    );
    emit(
      `Revoked ${input.apiKeyId}, but could not purge the identity cache; ${CACHE_CEILING}.`,
    );
  }
  return result.kind;
}
