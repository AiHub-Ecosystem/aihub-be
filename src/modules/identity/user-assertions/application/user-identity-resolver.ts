import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { isEndUserId } from '@/common/security/end-user-id';
import type {
  OrganizationIdentityConfig,
  OrganizationIdentityConfigRepositoryPort,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  assertionFailureBudgetExceeded,
  identityProviderUnavailable,
  invalidDeclaredUserId,
} from '@/modules/identity/shared/application/user-identity-errors';
import type { UserAssertionFailureBudgetPort } from './user-assertion-failure-budget.port';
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
    private readonly failureBudget?: UserAssertionFailureBudgetPort,
  ) {}

  async resolve(input: UserIdentityInput): Promise<ResolvedUserIdentity> {
    const config = await this.loadConfig(input.organizationId);
    if (config !== null) {
      if (input.value === undefined) {
        recordRejected('auth');
        throw userIdentityRequired();
      }
      const configVersion = config.jwksCacheVersion;
      const reservation = await this.reserveFailureBudget(
        input.apiKeyId,
        input.failureBudgetLimit,
      );
      try {
        const verified = await this.verifier.verify({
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
        });
        await reservation?.release();
        return { ...verified, mode: 'signed_assertion' };
      } catch (error) {
        // A failed verification keeps its unit: that failure is what the
        // budget counts. An outage is not the caller's failure, so it does not
        // spend the budget.
        if (isIdentityOutage(error)) {
          await reservation?.release();
        }
        throw error;
      }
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

  private async reserveFailureBudget(
    keyId: string | undefined,
    limit: number | undefined,
  ): Promise<{ release(): Promise<void> } | undefined> {
    const budget = this.failureBudget;
    if (budget === undefined || keyId === undefined || limit === undefined) {
      return undefined;
    }

    const decision = await budget.reserveFailure({ keyId, limit });
    if (!decision.allowed) {
      recordRejected('rate_limit');
      throw assertionFailureBudgetExceeded(decision.retryAfterMs);
    }
    return decision.reservation;
  }
}

function isIdentityOutage(error: unknown): boolean {
  return (
    error instanceof AppError && error.code === 'IDENTITY_PROVIDER_UNAVAILABLE'
  );
}
