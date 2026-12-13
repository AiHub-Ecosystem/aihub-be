import {
  recordIdentityCacheCoalescedWait,
  recordJwksRefreshFailure,
} from '@/common/observability/metrics/metrics';
import type { PublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { identityProviderUnavailable } from '@/modules/identity/shared/application/user-identity-errors';
import type { DnsResolverFactory } from './jwks-host-safety';
import { type JwksFetcher, fetchRemoteJwks } from './jwks-remote-fetch';
import {
  JWKS_MAX_CONCURRENT_ORGANIZATIONS,
  JwksCapacityError,
} from './jwks-resolution-steps';

export interface FetchedJwks {
  readonly jwks: PublicJsonWebKeySet;
  readonly fetchedAt: number;
  readonly fetchedAtElapsed: number;
}

export async function fetchRemoteJwksForOrganization(
  flights: Map<
    string,
    { readonly key: string; readonly promise: Promise<FetchedJwks> }
  >,
  reservations: Map<string, string>,
  fetcher: JwksFetcher,
  resolverFactory: DnsResolverFactory,
  organizationId: string,
  url: string,
  key = url,
  now: () => number = Date.now,
): Promise<FetchedJwks> {
  const existing = flights.get(organizationId);
  if (existing !== undefined) {
    if (existing.key !== key) return Promise.reject(new JwksCapacityError());
    recordIdentityCacheCoalescedWait('jwks');
    return existing.promise;
  }
  const reservation = reservations.get(organizationId);
  if (reservation !== undefined && reservation !== key) {
    return Promise.reject(new JwksCapacityError());
  }
  const occupied = new Set([...flights.keys(), ...reservations.keys()]);
  if (
    !occupied.has(organizationId) &&
    occupied.size >= JWKS_MAX_CONCURRENT_ORGANIZATIONS
  ) {
    return Promise.reject(new JwksCapacityError());
  }

  let fetched: FetchedJwks | undefined;
  const promise = Promise.resolve()
    .then(async () =>
      fetchRemoteJwks(url, fetcher, resolverFactory, (jwks) => {
        // Capture before dispatcher cleanup or a waiter can delay publication.
        fetched = {
          jwks,
          fetchedAt: now(),
          fetchedAtElapsed: performance.now(),
        };
      }),
    )
    .then(() => {
      if (fetched === undefined) throw identityProviderUnavailable();
      return fetched;
    })
    .catch((error: unknown) => {
      recordJwksRefreshFailure();
      throw error;
    })
    .finally(() => {
      if (flights.get(organizationId)?.promise === promise)
        flights.delete(organizationId);
    });
  flights.set(organizationId, { key, promise });
  return promise;
}
