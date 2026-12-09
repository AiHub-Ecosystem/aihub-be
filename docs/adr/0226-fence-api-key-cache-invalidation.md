# ADR-0226: Fence stale API-key cache writes and guard local hits with invalidation tombstones

- Status: Accepted; fills across local tombstone eviction amended by [ADR-0242](0242-fence-api-key-fills-across-local-tombstone-eviction.md); process-local freshness amended by [ADR-0247](0247-bound-api-key-cache-freshness-with-elapsed-time.md)
- Date: 2026-12-04
- Related issue: [#2284](https://github.com/AiHub-Ecosystem/aihub-be/issues/2284)
- Amends: [ADR-0114](0114-bounded-identity-cache-tiers.md), [ADR-0034](0034-organization-api-key-revocation-boundary.md)
- Related: [ADR-0006](0006-redis-scoped-role-fail-open.md), [ADR-0174](0174-bounded-uncached-api-key-lookups.md), [#75](https://github.com/AiHub-Ecosystem/aihub-be/issues/75), [#402](https://github.com/AiHub-Ecosystem/aihub-be/issues/402), [#2013](https://github.com/AiHub-Ecosystem/aihub-be/issues/2013)

## Context

Under [ADR-0114](0114-bounded-identity-cache-tiers.md) and [ADR-0034](0034-organization-api-key-revocation-boundary.md), revoking or rotating an Organization API key deleted the current process's L1 entry and the shared Redis record, while copies in other processes' L1 maps expired at their original deadline (up to 60 seconds). Two races left a revoked key authenticating even when Redis was healthy:

1. An in-flight PostgreSQL lookup that started before revocation could finish after the purge and write its pre-revocation active record back into L1 and Redis, reopening the window on every process until the original deadline even after a retried revocation.
2. An operator CLI purge or a purge in another app container could not reach another process's L1, leaving that process admitting the key until its local lease expired.

## Decision

While Redis is reachable, a revoked, rotated, or otherwise purged Organization API key stops authenticating on every process as soon as the purge completes.

1. **Tombstoning invalidation primitive.** Every API-key cache purge (application revoke/rotate use cases and operator CLI purges via `purgeApiKeyCache` in `src/cli/clients/runtime/cli-redis.ts` — `organization-api-key`, `organization-status`, and `organization-entitlement`) uses one atomic Redis Lua invalidation script that deletes the cached record and miss keys for the hash and sets an unsigned presence-only tombstone key (`aihub:v1:key:tombstone:<hash> = '1'`) with a 120-second TTL (twice the maximum 60-second positive TTL, outlasting any positive deadline and clock skew). Although #2284 named `identity-config` alongside the CLI purges, `src/cli/commands/identity-config.ts` only modifies Organization Identity Configurations and invalidates JWKS via `deleteJwks`; it holds no API-key cache entry to invalidate and is out of scope for the tombstone fence. The tombstone is unsigned because forging one can only refuse caching and force fresh PostgreSQL reads, never admit a key. The current process also records a bounded local tombstone (`1,024` entry cap, 120-second lifetime) and clears its local entry.
2. **Fenced writes.** Every positive Redis cache write is one atomic Lua operation that skips the write when the tombstone exists. Same-process fills skip L1 and Redis while the local tombstone exists; if the Redis Lua fence refuses a write, L1 drops the entry as well. Negative miss writes stay L1-only ([ADR-0174](0174-bounded-uncached-api-key-lookups.md)) and also skip while a local tombstone exists.
3. **Guarded reads.** Every positive L1 hit confirms with Redis that no tombstone exists before returning the record; if a tombstone exists, the process drops the L1 entry and treats the lookup as a miss. If that check fails because Redis is unavailable, the process fails open per [ADR-0006](0006-redis-scoped-role-fail-open.md), returns the bounded L1 entry, and records `aihub_redis_unavailable_total{seam="api_key_cache"}`. Redis reads fetch the positive record and tombstone together in one `MGET` and treat a present tombstone as a miss.
4. **In-flight failure and unchanged boundaries.** Failed invalidation writes remain swallowed and record the existing seam on `aihub_redis_unavailable_total`, leaving revoke/rotate responses unchanged so retrying revocation closes the window. Coalesced single-flight lookups, Sandbox fresh reads, TTLs and jitter, L1 entry caps, and [ADR-0174](0174-bounded-uncached-api-key-lookups.md) lookup budgets remain unchanged.
5. **Telemetry.** `aihub_api_key_cache_fence_refusals_total` counts `fill_refused` and `stale_l1_hit_refused` outcomes without carrying any key, hash, or Organization label.

## Residual Windows

Three bounded residual windows remain and are accepted:

1. **Redis outage:** when Redis cannot be reached, a process falls back to trusting its bounded L1 entry until that entry's original deadline (at most 60 seconds), per [ADR-0006](0006-redis-scoped-role-fail-open.md).
2. **Coalesced in-flight lookup:** a request that joins an already in-flight PostgreSQL lookup when the revocation committed is admitted once from that lookup's result; the lookup lasts one PostgreSQL round trip, and the tombstone fences its cache write so no subsequent request is admitted from cache.
3. **Blue-green deployment overlap:** a container running the previous release retains its unguarded L1 and unfenced writes until that container stops; new-release containers still ignore any stale Redis entry written by the previous release because their `MGET` checks the tombstone.

## Consequences

Revocation, rotation, and operator CLI purges take effect immediately across all processes whenever Redis is healthy, and pre-revocation lookups cannot repopulate either cache tier. Active keys add one lightweight Redis `GET` for tombstone confirmation on L1 hits while keeping PostgreSQL lookup volume unchanged. When an Organization is reinstated while a 120-second tombstone is still active, valid requests simply read PostgreSQL fresh until the tombstone expires rather than being refused.
