# ADR-0235: Withdraw a runtime slot only for its own failure, without failover

- Status: Accepted; implemented locally (#544); Sandbox host drill and Production enablement pending
- Date: 2026-12-05
- Related issue: [#544](https://github.com/AiHub-Ecosystem/aihub-be/issues/544)
- Amends: [ADR-0085](0085-per-tier-blue-green-cutover.md), which changes the nginx upstream only during a deploy or rollback

## Context

Outside a deploy each tier runs one application slot, because the old slot is stopped after cutover. `/health` is static liveness; `/ready` queries PostgreSQL and Redis. The container watchdog (#396) restarts a container Docker reports `unhealthy`, but nginx keeps sending it requests, so callers wait up to the route's proxy timeout or get a bare 502 or 504. A container that is exited or crash-looping is not restarted by the watchdog at all.

## Decision

**Only a slot's own failure withdraws it.** The watchdog probes `/health` on the ingress nginx uses for the active slot, once per run with a 5-second timeout: the published port in port mode, and the slot's socket from inside the container in socket mode. Two consecutive failures withdraw the route; two consecutive successes restore it. A PostgreSQL or Redis failure never withdraws a route, and `/ready` is not a withdrawal signal. Restart stays as #396 defined it: Docker `unhealthy`, at most three per hour. A failed withdrawal does not block the restart.

Probe infrastructure errors are `unknown`, not slot failures: sudo/Docker errors and outer deadlines leave counters unchanged, log the unknown result, and fail the watchdog job. The socket exec deadline exceeds the HTTP probe's own deadline, so a hung application still counts as a slot failure.

**A withdrawn route answers a controlled 503; there is no failover.** Every path on that public host, `/health` included, returns the public error envelope with `AI_SERVICE_UNAVAILABLE`, `retryable: true`, `Retry-After: 120`, and a header that marks the withdrawal. The previous slot is not started. Planned rate-format maintenance ([ADR-0228](0228-gateway-rate-window-clock-and-format-cutover.md)) takes precedence when both apply.

**The blue-green path owns the route.** `withdraw` and `restore` for one tier are commands of that path, recorded as a state flag that every nginx render applies, and applied through the fixed helper of [ADR-0079](0079-managed-nginx-configuration-on-shared-vps.md). They share the deployment lock: the watchdog skips the route step while a deploy or rollback holds it, without delaying restarts or other monitoring. A deploy or rollback that switches traffic to a verified candidate clears the flag. Deploy preflight still refuses an unhealthy active slot. No daemon and no host privilege is added.

**Enablement is per tier and off by default.** Sandbox is enabled and drilled first, then Production. `aihub_route_withdrawn{tier}` and a critical alert make a withdrawn route visible.

After an interrupted route change, the next enabled watchdog step reconciles the live config from the flag before probing, without resetting counters or requiring a healthy upstream. The withdrawal gauge stays 1 while either the flag or live config is withdrawn; snapshots left by KILL or reboot are removed under the next deployment lock.

## Consequences

- A PostgreSQL outage keeps its existing behavior: requests that need it receive `503 DATABASE_UNAVAILABLE` from the application, as the [degraded-mode matrix](../superpowers/specs/2026-09-07-aihub/14-degraded-mode-matrix.md) states. Withdrawal would replace that with a less precise error and refuse requests that do not need the database, and any other slot would share the fault.
- Starting the previous slot automatically was rejected: it is an unattended release rollback on a two-vCPU host, with migration and route-policy compatibility to judge.
- A static nginx mapping of 502 and 504 was rejected: a hung process would still hold requests until the proxy timeout.
- A tier has one slot, so a false withdrawal is an outage of that tier.
- Restoration lags recovery by up to two watchdog runs. There is no latch after repeated cycles; the two-run thresholds and the restart limit bound them.
- While the managed host jobs are suspended (#709), the watchdog does not run, so a withdrawn route stays withdrawn until an operator restores it.
- The in-container socket probe does not detect that nginx lacks permission on the socket directory; the deploy's public-edge probe covers that at cutover.
