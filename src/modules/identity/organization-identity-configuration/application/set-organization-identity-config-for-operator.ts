import type { JwksCachePort } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { applyIdentityConfigChange } from './apply-identity-config-change';
import type {
  DisableOrganizationIdentityConfigForOperatorResult,
  OrganizationIdentityConfigOperatorPort,
  SetOrganizationIdentityConfigForOperatorResult,
} from './operator-organization-identity-config.port';
import type {
  IdentityConfigAlgorithm,
  IdentityConfigPrecondition,
  IdentityConfigStatus,
} from './organization-identity-config-repository.port';
import { prepareIdentityConfigChange } from './prepare-identity-config-change';

export interface SetOrganizationIdentityConfigForOperatorCommandInput {
  readonly requestId: string;
  readonly occurredAt: Date;
  readonly actorUsername: string;
  readonly organizationId: string;
  readonly disableOnly: boolean;
  readonly issuer?: string;
  readonly jwksUrl?: string | null;
  readonly publicKeysJwks?: unknown;
  readonly allowedAlgorithms?: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds?: number;
  readonly status?: IdentityConfigStatus;
  readonly precondition?: IdentityConfigPrecondition;
}

type SetOrganizationIdentityConfigForOperatorCommandResult =
  | SetOrganizationIdentityConfigForOperatorResult
  | DisableOrganizationIdentityConfigForOperatorResult;

/**
 * Operator variant of the identity-configuration write. The owner use case
 * checks an owner membership; this one records a self-declared operator as
 * the actor. Validation, thumbprints, the cache-version bump and the audit
 * event stay on the shared repository path (#430).
 */
export class SetOrganizationIdentityConfigForOperator {
  constructor(
    private readonly configs: OrganizationIdentityConfigOperatorPort,
    private readonly keys: Pick<JwksKeyProviderPort, 'validateRemote'>,
    private readonly cache: Pick<JwksCachePort, 'deleteJwks'>,
  ) {}

  async set(
    input: SetOrganizationIdentityConfigForOperatorCommandInput,
  ): Promise<SetOrganizationIdentityConfigForOperatorCommandResult> {
    return applyIdentityConfigChange(
      input.organizationId,
      this.cache,
      async () => this.write(input),
    );
  }

  private async write(
    input: SetOrganizationIdentityConfigForOperatorCommandInput,
  ): Promise<SetOrganizationIdentityConfigForOperatorCommandResult> {
    if (input.disableOnly) {
      return this.configs.disableForOperator({
        requestId: input.requestId,
        occurredAt: input.occurredAt,
        actorUsername: input.actorUsername,
        organizationId: input.organizationId,
        ...(input.precondition === undefined
          ? {}
          : { precondition: input.precondition }),
      });
    }

    const existing = await this.configs.findByOrganizationId(
      input.organizationId,
    );
    const allowedAlgorithms =
      input.allowedAlgorithms ?? existing?.allowedAlgorithms;
    const maxAssertionTtlSeconds =
      input.maxAssertionTtlSeconds ?? existing?.maxAssertionTtlSeconds;
    const prepared = await prepareIdentityConfigChange(
      {
        organizationId: input.organizationId,
        issuer: input.issuer ?? '',
        jwksUrl: input.jwksUrl ?? null,
        publicKeysJwks: input.publicKeysJwks ?? null,
        ...(allowedAlgorithms === undefined ? {} : { allowedAlgorithms }),
        ...(maxAssertionTtlSeconds === undefined
          ? {}
          : { maxAssertionTtlSeconds }),
        allowInlineKeys: true,
      },
      this.keys,
    );
    return this.configs.setForOperator({
      ...prepared,
      requestId: input.requestId,
      occurredAt: input.occurredAt,
      actorUsername: input.actorUsername,
      organizationId: input.organizationId,
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.precondition === undefined
        ? {}
        : { precondition: input.precondition }),
    });
  }
}
