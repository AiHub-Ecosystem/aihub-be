# ADR-0245: Each Runtime tier has its own Redis on the app host

- Status: Accepted; implemented and released (#348).
- Date: 2026-12-09
- Approval: User accepted the recommended answers to Q1–Q11 in the issue #348 design discussion and confirmed the shared understanding on 2026-12-09.
- Related issue: [#348](https://github.com/AiHub-Ecosystem/aihub-be/issues/348)
- Amends: [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md) decision 5 (the email send-rate counter leaves the shared server), [spec 04-redis §F.6](../superpowers/specs/2026-09-07-aihub/04-redis.md#f6-two-operational-details-frequently-missed) (placement).
- Supersedes: [#583](https://github.com/AiHub-Ecosystem/aihub-be/issues/583) (an ACL user and key prefix on the shared server), [#1959](https://github.com/AiHub-Ecosystem/aihub-be/issues/1959) (one memory budget shared by both tiers).
- Related: [ADR-0019](0019-quota-reconciliation-from-durable-usage.md), [ADR-0104](0104-observe-shared-host-and-dependency-health.md), [#472](https://github.com/AiHub-Ecosystem/aihub-be/issues/472), [#1612](https://github.com/AiHub-Ecosystem/aihub-be/issues/1612).

## Context

After ADR-0244, Production still kept its Redis state on the Wispace Redis on the monitoring host. That server is shared with another application: AIHUB logs in as `default` (`+@all ~*`), its keys share database 0 with that application's keys, and both draw on one `maxmemory`. Any client of that server can read the API-key and JWKS caches that authorize requests, `FLUSHDB` AIHUB's counters, or fill memory so that AIHUB's writes fail. The connection is plain `redis://` across the public internet to a second host, guarded only by a source-address allowlist. With about 58 ms of round trip per command, a graded request spends 450–500 ms in Redis alone (#472).

`redis-sandbox` already showed the shape: an instance in the AIHUB Compose project, reachable only on the `backend` network, holding cache, counter and queue state that Postgres can rebuild.

## Decision

1. **One Redis per Runtime tier, on the app host.** `redis-production` joins `redis-sandbox` in the AIHUB Compose project. Neither publishes a port, so traffic never leaves the host and TLS is not needed. Each has its own password and its own `maxmemory`.
2. **One configuration for both.** Both run the same pinned Redis 8 image with spec §F.6 settings: an RDB snapshot every 15 minutes, no AOF, `maxmemory 256mb` with `noeviction`, and a 320 MiB container limit.
3. **One tenant per instance.** Each app logs in as `default` on its own instance. Restricted users are added only where another reader needs one, declared inline in the instance's config file: `aihub_exporter` on both (monitoring commands only), and `aihub_email_limiter` on `redis-production`.
4. **The email send-rate counter moves to `redis-production`.** It stays a Shared connection: Sandbox reaches it over `backend` as `aihub_email_limiter`, limited to its two keys and to database 2, and holds no other credential for that instance.
5. **Cutover without copying.** The new instance starts empty. The quota counter of the month rebuilds from `usage_records` (#371), and every other key is a cache, a short-lived counter or a queue wake-up that the job sweep re-sends. The overlap between the old and new app slot during the blue-green drain is accepted.
6. **Leave the shared server.** After cutover, AIHUB's keys and ACL users are removed from the Wispace Redis, the Vault versions holding its password are destroyed, and its allowlist for the AIHUB host is lifted. Rotating that server's `default` password belongs to its owner.
7. **Observe each instance.** One `redis_exporter` on the AIHUB host scrapes both instances, and the memory alert fires at 75% of each instance's own `maxmemory`, as spec §F.6 states.

## Consequences

- No other application can read, flush or exhaust AIHUB's Redis, and the cross-host round trip leaves the request path.
- AIHUB now operates two Redis instances: their memory, persistence and upgrades are its own. The data is still rebuildable, so losing either instance costs a cold start, not data.
- Rotating a Redis password is a two-password overlap in the runbook: add the new password, render and deploy, then remove the old one.
- The 200 ms gateway command timeout was calibrated for the cross-host round trip; it stays until measurements on the local instance justify a tighter value.
- `redis-sandbox` moves from Redis 7.4 to the Production-tested Redis 8 and from AOF to RDB.
