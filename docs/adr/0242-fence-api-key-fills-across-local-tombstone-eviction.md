# ADR-0242: Fence API-key cache fills across local tombstone eviction

- Status: Accepted; implemented locally (#2360), release pending.
- Date: 2026-12-08
- Approval: User accepted the recommended answers to Q1–Q9 in the issue #2360 design discussion and confirmed the final shared understanding on 2026-12-08.
- Related issue: [#2360](https://github.com/AiHub-Ecosystem/aihub-be/issues/2360)
- Amends: [ADR-0226](0226-fence-api-key-cache-invalidation.md) (fenced writes, telemetry, and the Redis-outage residual window only).
- Related: [ADR-0006](0006-redis-scoped-role-fail-open.md), [ADR-0114](0114-bounded-identity-cache-tiers.md), [ADR-0174](0174-bounded-uncached-api-key-lookups.md).

## Context

Under [ADR-0226](0226-fence-api-key-cache-invalidation.md), revoking or rotating an Organization API key records a local tombstone in the current process for 120 seconds. While that tombstone exists, a PostgreSQL lookup that started before the revocation cannot write its stale `active` record into L1. The local tombstone map shares the L1 bound of 1,024 entries and evicts its oldest entry when full.

If more than 1,024 other invalidations reach the same process within 120 seconds, the original tombstone is evicted early. A pre-revocation lookup that completes after the eviction then fills L1. If Redis is unavailable, the positive L1 hit cannot confirm the Redis tombstone and fails open under [ADR-0006](0006-redis-scoped-role-fail-open.md), so the revoked key authenticates until the entry's positive deadline. That re-admission lies outside the residual windows ADR-0226 accepted.

Natural tombstone expiry cannot cause this. A lookup captures its positive deadline before reading PostgreSQL, the positive deadline is at most 60 seconds, and a tombstone lives 120 seconds. Only early eviction loses the fence.

## Decision

A fill whose lookup began before an invalidation whose local fence was lost is refused, in L1 and Redis alike.

1. **Invalidation sequence.** Each process keeps a monotonic invalidation sequence. Every local tombstone records the sequence of the invalidation that created it.
2. **Fill ticket.** The API-key cache port begins a positive fill by returning a ticket that holds the positive deadline and the current invalidation sequence. The authenticator takes the ticket before the PostgreSQL read and passes it to the fill. The concrete identity store still defaults the ticket for the N-1 compatibility probe, which calls it on both releases; a ticket taken at call time is fenced by the local and Redis tombstones but can never predate the watermark, which is correct only for a caller with no earlier lookup to protect. Every lookup passes the ticket it took before reading PostgreSQL.
3. **Lost-fence watermark.** Evicting a local tombstone whose lifetime has not ended raises a watermark to at least that tombstone's sequence. A fill is refused when its ticket's sequence is below the watermark, and also when the local tombstone for its hash is present, as before. Refusal is conservative: it can refuse an unrelated fill that began before the eviction, which then reads PostgreSQL again; it never admits a key.
4. **Memory and clock.** Both maps keep their 1,024-entry bound; the fence adds one integer per tombstone and one watermark. No clock is involved in the sequence or the watermark.
5. **Telemetry.** `aihub_api_key_cache_local_tombstone_evictions_total` counts evictions of still-live local tombstones; an already-expired tombstone is not counted. A fill refused by the watermark counts under the existing `aihub_api_key_cache_fence_refusals_total{outcome="fill_refused"}`. Neither metric carries a key, hash, or Organization label.

## Recovery

The fence recovers without operator action. Only fills that began before the eviction are refused; the next lookup that begins after the eviction fills the cache normally, so a newly active or reinstated key is never permanently refused. A process restart resets the sequence and the watermark together with every in-flight fill, so no fill that began before the restart can complete against the reset watermark.

When the eviction counter rises while `aihub_redis_unavailable_total{seam="api_key_cache"}` is also rising, restore Redis, then retry the revocations and rotations issued during the outage. [ADR-0226](0226-fence-api-key-cache-invalidation.md) already establishes that a retried revocation closes the window across processes.

## Residual windows

[ADR-0226](0226-fence-api-key-cache-invalidation.md)'s three residual windows remain. This decision narrows the first of them, the Redis-outage window:

- In the process that ran the revocation, a stale fill can no longer re-open the key after its local tombstone is evicted.
- Other processes still trust their existing L1 entries until the original deadline during a Redis outage, because they never hold the local tombstone.
- Operator CLI purges (`organization-api-key`, `organization-status`, `organization-entitlement`) run in a separate process and write only to Redis. They do not share the local fence, so a CLI purge during a Redis outage stays within the Redis-outage window.

## Consequences

A revoked or rotated key is not re-admitted from a stale fill in the revoking process, regardless of how many other invalidations that process handles. The cost is that, during an invalidation burst that evicts live tombstones, lookups already in flight are not cached and read PostgreSQL again within the existing lookup budgets of [ADR-0174](0174-bounded-uncached-api-key-lookups.md). The Redis tombstone protocol, the TTLs and jitter, Sandbox fresh reads, the revoke and rotate responses, and the fail-open rule for keys whose fence is intact are unchanged.
