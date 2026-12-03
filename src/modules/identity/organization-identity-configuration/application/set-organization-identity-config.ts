import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';
import {
  forbidden,
  requireMembershipOfOpenOrganization,
} from '@/modules/identity/membership/application/organization-membership.authorization';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import type { JwksCachePort } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { applyIdentityConfigChange } from './apply-identity-config-change';
import type {
  IdentityConfigAlgorithm,
  IdentityConfigPrecondition,
  OrganizationIdentityConfigRepositoryPort,
  StoredOrganizationIdentityConfig,
} from './organization-identity-config-repository.port';
import { prepareIdentityConfigChange } from './prepare-identity-config-change';

const IDENTITY_CONFIG_ACCESS_FORBIDDEN =
  'Organization identity configuration access is forbidden';

export interface SetOrganizationIdentityConfigInput {
  readonly context: RequestContext;
  readonly userId: string;
  readonly organizationId: string;
  readonly issuer: string;
  readonly jwksUrl?: string | null;
  readonly publicKeysJwks?: unknown;
  readonly allowedAlgorithms?: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds?: number;
  /** Absent means the write is unconditional. */
  readonly precondition?: IdentityConfigPrecondition;
}

export type SetOrganizationIdentityConfigResult =
  StoredOrganizationIdentityConfig;

function preconditionFailed(): AppError {
  return new AppError({
    code: 'PRECONDITION_FAILED',
    message:
      'The identity configuration changed since it was read. Read it again and resend the change.',
    retryable: false,
  });
}

export class SetOrganizationIdentityConfig {
  constructor(
    private readonly membership: Pick<
      OrganizationMembershipPort,
      'resolveMembership'
    >,
    private readonly configs: Pick<
      OrganizationIdentityConfigRepositoryPort,
      'saveForOwner'
    >,
    private readonly keys: Pick<JwksKeyProviderPort, 'validateRemote'>,
    private readonly cache: Pick<JwksCachePort, 'deleteJwks'>,
  ) {}

  async set(
    input: SetOrganizationIdentityConfigInput,
  ): Promise<SetOrganizationIdentityConfigResult> {
    const caller = await requireMembershipOfOpenOrganization(
      this.membership,
      {
        context: input.context,
        userId: input.userId,
        organizationId: input.organizationId,
      },
      IDENTITY_CONFIG_ACCESS_FORBIDDEN,
    );
    if (caller.role !== 'owner') {
      throw forbidden(IDENTITY_CONFIG_ACCESS_FORBIDDEN);
    }

    const prepared = await prepareIdentityConfigChange(input, this.keys);

    const saved = await applyIdentityConfigChange(
      input.organizationId,
      this.cache,
      () =>
        this.configs.saveForOwner({
          context: input.context,
          userId: input.userId,
          organizationId: input.organizationId,
          ...prepared,
          ...(input.precondition === undefined
            ? {}
            : { precondition: input.precondition }),
        }),
    );
    if (saved.kind === 'forbidden') {
      throw forbidden(IDENTITY_CONFIG_ACCESS_FORBIDDEN);
    }
    if (saved.kind === 'precondition_failed') {
      throw preconditionFailed();
    }

    return saved.config;
  }
}
