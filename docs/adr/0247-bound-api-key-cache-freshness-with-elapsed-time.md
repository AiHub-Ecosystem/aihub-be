# ADR-0247: Bound API-key cache freshness with elapsed time

- Status: Accepted; amends ADR-0114 and ADR-0226.
- Date: 2026-12-09
- Related issue: [#2316](https://github.com/AiHub-Ecosystem/aihub-be/issues/2316)
- Amends: [ADR-0114](0114-bounded-identity-cache-tiers.md), [ADR-0226](0226-fence-api-key-cache-invalidation.md)
- Related: [ADR-0006](0006-redis-scoped-role-fail-open.md), [ADR-0174](0174-bounded-uncached-api-key-lookups.md), [ADR-0242](0242-fence-api-key-fills-across-local-tombstone-eviction.md)

## Context

The API-key cache mixed epoch wall-clock time with the process-relative
`performance.now()`. A fill took a wall-clock `freshUntil` before the durable
lookup, then converted `freshUntil - Date.now()` into an L1 deadline. A wall
clock step between those operations could extend or shorten the L1 lifetime.
When Redis was unavailable, the extended positive entry could keep a revoked or
environment-changed key accepted past its intended freshness bound. Redis reads
also bounded L1 with a wall-clock subtraction from another process's metadata,
so a blue-green wall-clock offset could affect the local deadline.

## Decision

1. **Elapsed-time L1 bound.** A process-local API-key entry is bounded only by
   elapsed process time. Positive entries live at most
   `shortenedTtl(60 s)`, negative entries at most `shortenedTtl(30 s)`, and the
   invalidation tombstone remains 120 s. No wall-clock skew allowance is added
   to L1.
2. **Ticket keeps both clocks.** `ApiKeyCacheFillTicket` keeps `freshUntil` as
   epoch wall-clock metadata for Redis and N-1 compatibility, and adds an
   optional elapsed-time deadline. `set()` uses the elapsed deadline for L1.
   When a legacy or N-1 ticket omits it, `set()` falls back to
   `elapsedNow() + min(remaining wall-clock, the maximum TTL)`.
3. **Redis metadata stays compatible.** The Redis TTL is still derived from
   `freshUntil - Date.now()`. A non-positive remainder skips the fill.
4. **PTTL owns the Redis-derived L1 lifetime.** A verified Redis entry uses
   only `PTTL` for its local deadline. `-1` or `-2` deletes the entry and is
   treated as a miss. The reader no longer compares a persisted epoch deadline
   directly with a monotonic timestamp.
5. **Clock controls and diagnostics.** The cache accepts optional wall-clock
   and elapsed-clock functions so tests can control them independently.
   `aihub_api_key_cache_temporal_skew_total{outcome}` records `wall_ahead` or
   `wall_behind` when the wall-derived remainder differs from PTTL by more than
   one second. It carries no key, hash, or Organization label.
6. **Unchanged boundaries.** Redis-unavailable behavior remains fail-open under
   ADR-0006 and ADR-0226. Local tombstones are checked first. The 120-second
   tombstone fence, same-process invalidation, Redis fencing, Sandbox fresh reads,
   and API-key expiry/status checks remain unchanged. Durable key expiry and
   Organization status are always checked against the authoritative record.

## Consequences

A wall-clock step can no longer extend or shorten an L1 entry. A clock offset
between blue-green processes affects only Redis metadata and is observable
through the bounded skew counter. A process whose Redis read fails still uses a
valid L1 entry until its elapsed deadline, as ADR-0006 accepts.
