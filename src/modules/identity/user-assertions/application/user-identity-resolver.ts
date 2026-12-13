import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { isEndUserId } from '@/common/security/end-user-id';
import type {
  OrganizationIdentityConfig,
  OrganizationIdentityConfigRepositoryPort,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  identityProviderUnavailable,
  invalidDeclaredUserId,
} from '@/modules/identity/shared/application/user-identity-errors';
import type { UserAssertionVerifier } from './user-assertion-verifier';
import type {
  ResolvedUserIdentity,
  UserIdentityInput,
  UserIdentityResolverPort,
} from './user-identity-resolver.port';

/**
 * Chooses the User Identity form from the Organization's saved identity
 * configuration, never from the shape of the value (ADR-0053). An active
 * configuration demands a Signed User Assertion. Without one, declared mode
 * accepts the supplied ID or invokes the caller's ID generator. A
 * configuration-store failure is an outage, not "no
 * configuration", so it never falls through to the declared form.
 */
export class UserIdentityResolver implements UserIdentityResolverPort {
  constructor(
    private readonly configRepository: Pick<
      OrganizationIdentityConfigRepositoryPort,
      'findActiveByOrganizationId'
    >,
    private readonly verifier: Pick<UserAssertionVerifier, 'verify'>,
  ) {}

  async resolve(input: UserIdentityInput): Promise<ResolvedUserIdentity> {
    const config = await this.loadConfig(input.organizationId);
    if (config !== null) {
      if (input.value === undefined) {
        recordRejected('auth');
        throw userIdentityRequired();
      }
      const configVersion = config.jwksCacheVersion;
      return {
        ...(await this.verifier.verify({
          signedAssertion: input.value,
          organizationId: input.organizationId,
          config,
          ...(configVersion === undefined
            ? {}
            : {
                isConfigurationCurrent: async () =>
                  this.isConfigurationCurrent(
                    input.organizationId,
                    configVersion,
                  ),
              }),
        })),
        mode: 'signed_assertion',
      };
    }

    const userId = input.value ?? input.generate();
    if (!isEndUserId(userId)) {
      throw invalidDeclaredUserId();
    }

    return {
      userId,
      organizationId: input.organizationId,
      scopes: [],
      mode: 'declared_id',
    };
  }

  private async loadConfig(
    organizationId: string,
  ): Promise<OrganizationIdentityConfig | null> {
    try {
      return await this.configRepository.findActiveByOrganizationId(
        organizationId,
      );
    } catch (error) {
      throw identityProviderUnavailable(error);
    }
  }

  private async isConfigurationCurrent(
    organizationId: string,
    version: string,
  ): Promise<boolean> {
    const current = await this.loadConfig(organizationId);
    return current?.jwksCacheVersion === version;
  }
}
