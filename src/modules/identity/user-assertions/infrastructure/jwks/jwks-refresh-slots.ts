import { JWKS_MAX_CONCURRENT_ORGANIZATIONS } from './jwks-resolution-steps';

export function reserveJwksRefreshSlot(
  flights: ReadonlyMap<string, unknown>,
  reservations: Map<string, string>,
  organizationId: string,
  key: string,
): boolean {
  const existing = reservations.get(organizationId);
  if (existing !== undefined) {
    return existing === key;
  }
  const occupied = new Set([...flights.keys(), ...reservations.keys()]);
  if (
    !occupied.has(organizationId) &&
    occupied.size >= JWKS_MAX_CONCURRENT_ORGANIZATIONS
  ) {
    return false;
  }
  reservations.set(organizationId, key);
  return true;
}

export function releaseJwksRefreshSlot(
  reservations: Map<string, string>,
  organizationId: string,
  key: string,
): void {
  if (reservations.get(organizationId) === key) {
    reservations.delete(organizationId);
  }
}
