import {
  recordIdentityCacheCoalescedWait,
  recordJwksRefreshFailure,
} from '@/common/observability/metrics/metrics';
import type { PublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';

import type { DnsResolverFactory } from './jwks-host-safety';
import { type JwksFetcher, fetchRemoteJwks } from './jwks-remote-fetch';
import {
  JWKS_MAX_CONCURRENT_ORGANIZATIONS,
  JwksCapacityError,
} from './jwks-resolution-steps';

export function fetchRemoteJwksForOrganization(
  flights: Map<
    string,
    { readonly key: string; readonly promise: Promise<PublicJsonWebKeySet> }
  >,
  reservations: Map<string, string>,
  fetcher: JwksFetcher,
  resolverFactory: DnsResolverFactory,
  organizationId: string,
  url: string,
  key = url,
): Promise<PublicJsonWebKeySet> {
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

  let flight: {
    readonly key: string;
    readonly promise: Promise<PublicJsonWebKeySet>;
  };
  const promise = Promise.resolve()
    .then(() => fetchRemoteJwks(url, fetcher, resolverFactory))
    .catch((error: unknown) => {
      recordJwksRefreshFailure();
      throw error;
    })
    .finally(() => {
      if (flights.get(organizationId) === flight) {
        flights.delete(organizationId);
      }
    });
  flight = { key, promise };
  flights.set(organizationId, flight);
  return promise;
}
