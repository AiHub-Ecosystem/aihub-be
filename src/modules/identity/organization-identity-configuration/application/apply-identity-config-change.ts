import { AppError } from '@/common/errors/app-error';
import type { JwksCachePort } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { StoredOrganizationIdentityConfig } from './organization-identity-config-repository.port';

export async function applyIdentityConfigChange<
  Result extends {
    readonly kind: string;
    readonly config?: StoredOrganizationIdentityConfig;
  },
>(
  organizationId: string,
  cache: Pick<JwksCachePort, 'deleteJwks'>,
  write: () => Promise<Result>,
): Promise<Result> {
  const result = await write();
  if (result.config !== undefined) {
    try {
      await cache.deleteJwks(
        organizationId,
        result.config.jwksCacheVersion ?? '1',
      );
    } catch {
      throw new AppError({
        code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
        message:
          'Identity configuration was saved but its cache could not be cleared; repeat an unconditional write, or re-read the configuration and retry a conditional one with its current revision',
        retryable: true,
      });
    }
  }
  return result;
}
