import type { LookupFunction } from 'node:net';

const AI_SERVICE_DNS_CACHE_TTL_MS = 60_000;

type DnsLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

interface CachedDnsAddresses {
  readonly addresses: readonly { address: string; family: number }[];
  readonly expiresAt: number;
}

function serveDnsAddresses(
  addresses: readonly { address: string; family: number }[],
  all: boolean,
  callback: DnsLookupCallback,
): void {
  if (all) {
    callback(null, [...addresses]);
    return;
  }
  const first = addresses[0];
  if (first === undefined) {
    callback(null, '', 0);
    return;
  }
  callback(null, first.address, first.family);
}

/**
 * #2144: caches system DNS answers for AI Service pool connections.
 *
 * undici's `interceptors.dns()` composed on a Pool does not stop the Pool
 * resolving its own origin per connection (probed against undici 8.12:
 * `Pool.compose(interceptors.dns(...))` still called libuv `getaddrinfo`
 * and never the injected lookup), and moving to a shared Agent would hide
 * the per-origin Pools whose queued stats the gateway reports.
 * `connect.lookup` is the seam Pool connections actually resolve through.
 *
 * `dns.lookup` reports no record TTL, so entries live a fixed 60 seconds.
 * The full dual-stack answer is cached; the connector still tries the
 * addresses in resolver order. Resolution failures pass through untouched
 * (ENOTFOUND, EAI_AGAIN, ...) so the pre-send classification in the gateway
 * client is unchanged. The JWKS fetch keeps its own pinned resolution and
 * is not behind this cache.
 */
export function createCachingDnsLookup(lookup: LookupFunction): LookupFunction {
  const cache = new Map<string, CachedDnsAddresses>();
  return (hostname, options, callback) => {
    if ((options.family ?? 0) !== 0) {
      // A family-pinned caller gets a family-filtered answer; caching it
      // under the hostname would serve the wrong families to other callers.
      lookup(hostname, options, callback);
      return;
    }
    const cached = cache.get(hostname);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      serveDnsAddresses(cached.addresses, options.all === true, callback);
      return;
    }
    lookup(hostname, { ...options, all: true }, (error, result, family) => {
      if (error !== null) {
        callback(error, options.all === true ? [] : '', 0);
        return;
      }
      if (!Array.isArray(result)) {
        // A lookup that ignores `all: true` answered in single form; pass
        // its answer through instead of caching a guessed family.
        callback(null, result, family);
        return;
      }
      if (result.length > 0) {
        cache.set(hostname, {
          addresses: result,
          expiresAt: Date.now() + AI_SERVICE_DNS_CACHE_TTL_MS,
        });
      }
      serveDnsAddresses(result, options.all === true, callback);
    });
  };
}
