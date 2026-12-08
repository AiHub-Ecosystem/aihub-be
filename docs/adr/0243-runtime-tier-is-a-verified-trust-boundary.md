# ADR-0243: The Runtime tier is a verified trust boundary

- Status: Accepted; implemented and released 2026-12-08 (#1969); amended by [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md).
- Date: 2026-12-08
- Approval: User accepted the recommended answers to Q1–Q17 in the issue #1969 design discussion and confirmed the shared understanding on 2026-12-08.
- Related issue: [#1969](https://github.com/AiHub-Ecosystem/aihub-be/issues/1969)
- Amends: [ADR-0017](0017-sandbox-environment-boundary.md) (how a process proves which tier it runs as).
- Related: [ADR-0056](0056-customer-sandbox-test-tier.md), [#351](https://github.com/AiHub-Ecosystem/aihub-be/issues/351).

## Context

`AIHUB_RUNTIME_DATABASE_SCOPE` declares a process's Runtime tier, `production` or `sandbox`. It decides at once which secret fields the process reads (database, pooler, control-plane read, email WAL, Redis), which hostnames the request resolver admits, and which tier the background workers act on. Nothing outside the process confirmed it.

The HTTP path is fail-closed by two independent choices: the Sandbox nginx site serves only the Sandbox hostname, and the resolver admits that hostname only when the tier is `sandbox`. The background workers have no second gate. The email outbox poller, the email WAL consumer, quota reconciliation, the public-API usage flush and the Speaking job sweep all start from `NODE_ENV` and connection presence inside the API process, in `onModuleInit`.

Until [#351](https://github.com/AiHub-Ecosystem/aihub-be/issues/351) ships, both tiers share one Postgres server (databases `aihub` and `aihub_sandbox`), one Redis (logical databases `/0` and `/1`), and one rendered secret bundle that carries both `url` and `sandbox_url` into every app container. A Sandbox container declared `production` would therefore receive working Production credentials, refuse every HTTP request, and still run reconciliation and sweeps against Production and take the Production email replication slot. `/health` is static and the deploy path's edge probe calls only it, so a green deploy said nothing about tier.

## Decision

A process proves its declared Runtime tier before it starts, and the deploy path checks it again before routing traffic.

1. **Boot proof.** `scripts/runtime/runtime-entrypoint.mjs`, the image entrypoint for the API, migrations and every operator command, calls `verifyRuntimeTier` after loading connections and before importing its target. In `production` and `staging` it runs `SELECT current_database()` on the runtime database connection (the pooler when enabled) and compares the answer with the tier's database: `production` → `aihub`, `sandbox` → `aihub_sandbox`. Development and test skip the proof.
2. **Tier-owned connections only.** Beside the runtime database, the email WAL URL must name the tier's database (a replication connection cannot sit behind the pooler, so its URL is what it reaches), and the runtime Redis URL must select the tier's logical database (`/0` or `/1`). The control-plane read connection, the email send budget and the shared send-rate Redis (`/2`) reach Production data from both tiers by design ([ADR-0056](0056-customer-sandbox-test-tier.md)) and are not checked.
3. **Fail closed, name no secret.** A mismatch, an unreachable database, or a missing or invalid setting stops the process. The message names the declared tier, the expected and reached database or Redis index, and never a URL, host, user or password.
4. **No per-worker gate.** Background workers do not check the tier themselves: the entrypoint exits before `onModuleInit` can start one, and a sixth worker is covered without remembering a gate. This is the recorded decision the issue's third criterion allows.
5. **Readiness reports the tier.** The loopback-only `/ready` adds `runtimeTier` and `database`, the latter from `current_database()` on the runtime connection, or `null` when it cannot answer. `/health` stays static.
6. **The deploy path compares.** `probe_container_dependencies` derives the expected tier from the container's Compose service name (a name containing `sandbox` → `sandbox`, otherwise `production`), not from the container's own declaration, and both the readiness wait that runs before traffic moves and the post-cutover dependency smoke fail with `TIER_MISMATCH` when `/ready` disagrees. Images older than this decision ship a probe that ignores the expectation, so rolling back to one still works.
7. **Each service declares its tier.** No `x-*` block in the production Compose file may set the variable, and every service that loads runtime connections must set the tier its name implies. `scripts/ci/compose/check-runtime-tier-compose.cjs` enforces both in `check:compose` and CI.
8. **The names are fixed.** A deployment whose tier databases are named otherwise (a future staging host, for example) fails the proof until a decision records its names.

## Consequences

- A wrong declaration can no longer act on the other tier's data, from the API, a migration, or a scheduled operator command.
- **Residual risk until #351:** a wrongly declared container still _holds_ the other tier's credentials, because the bundle is shared. This decision stops it acting on them; it does not stop it reading them. #351 removes the exposure.
- A container now needs its database at boot, including the CI image boot, which points the runtime database at the job's PostgreSQL service. If Postgres is down, the process exits and restarts under Compose's policy instead of starting degraded; blue-green does not promote such a slot, and the active slot keeps serving.
- The deployment runbook (`docs/operations/deploy-vps.md`) describes per-tier credential directories that are #351's target state, not today's shared bundle; it is corrected under #351.
