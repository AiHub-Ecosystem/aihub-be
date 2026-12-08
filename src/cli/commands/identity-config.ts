import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { connectCliRedis } from '@/cli/clients/runtime/cli-redis';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { AppError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import type {
  IdentityConfigAlgorithm,
  IdentityConfigStatus,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { PostgresOperatorOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-operator-organization-identity-config.repository';
import {
  type OrganizationIdentityConfigOperatorPort,
  SetOrganizationIdentityConfigForOperator,
  type SetOrganizationIdentityConfigForOperatorCommandInput,
  type SetOrganizationIdentityConfigForOperatorResult,
} from '@/modules/identity/public/operator-identity-config';
import { IoredisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import type { JwksCachePort } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { JwksKeyProvider } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-key-provider';

export interface SetIdentityConfigCliInput {
  readonly databaseUrl: string;
  readonly redisUrl: string | undefined;
  readonly organizationId: string;
  readonly actorUsername: string;
  readonly disableOnly: boolean;
  readonly issuer?: string;
  readonly jwksUrl?: string | null;
  readonly publicKeysJwks?: unknown;
  readonly allowedAlgorithms?: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds?: number;
  readonly status?: IdentityConfigStatus;
  readonly expectRevision?: string;
  readonly repository?: OrganizationIdentityConfigOperatorPort;
  readonly keys?: Pick<JwksKeyProviderPort, 'validateRemote'>;
  readonly cache?: JwksCachePort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type SetIdentityConfigCliOutcome =
  | SetOrganizationIdentityConfigForOperatorResult['kind']
  | 'disabled'
  | 'already_disabled'
  | 'config_not_found';

export async function runSetIdentityConfigCommand(
  input: SetIdentityConfigCliInput,
): Promise<SetIdentityConfigCliOutcome> {
  const emit = input.emit ?? console.log;
  if (
    input.expectRevision !== undefined &&
    !/^[1-9]\d*$/.test(input.expectRevision)
  ) {
    throw invalidRequest();
  }
  const repository =
    input.repository ??
    new PostgresOperatorOrganizationIdentityConfigRepository(
      await createOperatorIdentityClient(input.databaseUrl),
    );

  let store: RedisIdentityStore | undefined;
  try {
    const { result } = await runOperatorCommand(
      repository,
      input.now,
      async ({ requestId, occurredAt }) => {
        let cache = input.cache;
        if (cache === undefined) {
          const redisUrl = input.redisUrl?.trim() ?? '';
          if (redisUrl.length === 0) {
            throw new AppError({
              code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
              message:
                'REDIS_URL is required so an identity-configuration change invalidates the JWKS cache immediately',
              retryable: false,
            });
          }
          // identity-config only mutates JWKS configuration (deleteJwks); it has
          // no API-key cache entry to invalidate and stays outside the #2284 fence.
          store = new RedisIdentityStore(
            redisUrl,
            new IoredisIdentityClient(await connectCliRedis(redisUrl)),
          );
          cache = store;
        }
        const setter = new SetOrganizationIdentityConfigForOperator(
          repository,
          input.keys ?? new JwksKeyProvider(cache),
          cache,
        );
        const command: SetOrganizationIdentityConfigForOperatorCommandInput = {
          requestId,
          occurredAt,
          actorUsername: input.actorUsername,
          organizationId: input.organizationId,
          disableOnly: input.disableOnly,
          ...(input.issuer === undefined ? {} : { issuer: input.issuer }),
          ...(input.jwksUrl === undefined ? {} : { jwksUrl: input.jwksUrl }),
          ...(input.publicKeysJwks === undefined
            ? {}
            : { publicKeysJwks: input.publicKeysJwks }),
          ...(input.allowedAlgorithms === undefined
            ? {}
            : { allowedAlgorithms: input.allowedAlgorithms }),
          ...(input.maxAssertionTtlSeconds === undefined
            ? {}
            : { maxAssertionTtlSeconds: input.maxAssertionTtlSeconds }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.expectRevision === undefined
            ? {}
            : {
                precondition: {
                  kind: 'revision' as const,
                  revision: input.expectRevision,
                },
              }),
        };
        return setter.set(command);
      },
    );

    if ('config' in result) {
      emit(input.organizationId);
    } else if (result.kind === 'organization_not_found') {
      emit(`Organization ${input.organizationId} was not found.`);
    } else if (result.kind === 'actor_invalid') {
      emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    } else if (result.kind === 'precondition_failed') {
      emit(
        'The identity configuration changed; read it again before retrying.',
      );
    } else {
      emit(
        `Organization ${input.organizationId} has no identity configuration.`,
      );
    }
    return result.kind;
  } finally {
    await store?.onModuleDestroy();
  }
}
