# VPS deployment

This is the production baseline for the single-node Compose deployment. It uses
AIHUB's own PostgreSQL, `aihub-postgres`, holding both tier databases
(ADR-0246, #298; until the operator cutover below runs, the existing
`aihub-db` remains live and nothing depends on the new service), runs one
Redis per Runtime tier
(`redis-production`, `redis-sandbox`; ADR-0245), and renders downstream
runtime credentials through Vault Agent. When sandbox isolation is enabled,
`app-sandbox` is a second container from the same image. Its usage,
idempotency, and dispatch budgets use `aihub_sandbox` and `redis-sandbox`; Organization, API-key, and identity-configuration records stay
in the production control-plane database and are read through a least-privilege
database login.

**Public TLS is terminated by nginx on the host, not by this Compose stack.**
The `app` service binds `127.0.0.1:${AIHUB_APP_PORT}` and `app-sandbox` binds
`127.0.0.1:${AIHUB_SANDBOX_APP_PORT}`; nginx owns ports 80 and 443 and proxies
each hostname to its matching loopback port. See
[The public edge](#the-public-edge) before changing hostnames or certificates.

## Prerequisites

### Deploy identity trust boundary (#58)

The accepted target is a constrained deploy identity using rootless Docker.
This is not yet implemented on Production: the current account's sudo rules
still grant root-equivalent access through Docker and other commands. Do not
remove those current permissions until the rootless CD deploy and rollback
paths have been rehearsed. After that rehearsal, remove Docker/dockerd,
package-management, `dpkg`, Certbot, root-editor, general nginx/systemctl, and
`/var/www/autonginx.sh` sudo access. Host maintenance and hostname/certificate
changes belong to a separately supervised operator process.

The only planned deploy-user sudo exception is the fixed no-argument AIHUB
nginx helper. Keep CD invocation disabled until the staged-file race and
server-name/certificate allowlist protections in [#434](https://github.com/AiHub-Ecosystem/aihub-be/issues/434)
are implemented and verified. This decision is recorded in
[ADR-0179](../adr/0179-constrain-the-production-deploy-identity.md).

- Docker Engine with the Compose plugin.
- DNS `A/AAAA` for `AIHUB_PRODUCTION_HOST` pointing to this VPS, and an nginx
  server block for it. Ports 80 and 443 are already held by nginx.
- Add DNS and an nginx server block for `AIHUB_SANDBOX_HOST` when it is
  configured. Leave an unused tier blank: a blank tier is absent from the
  application's hostname map, so no `Host` header can select it.
- nginx uses `AIHUB_APP_PORT` (default `3021`) as its upstream.
- An isolated sandbox needs `AIHUB_SANDBOX_ENABLED=true`,
  `AIHUB_SANDBOX_HOST`, `AIHUB_SANDBOX_ORG_IDS`, and
  `AIHUB_SANDBOX_APP_PORT` (default `3022`). It also has its own Vault AppRole,
  Agent, role ID file, and rendered directory. Its runtime policy reads only
  `secret/data/aihub/sandbox/` paths.
- The external Docker network `aihub-production_backend` with subnet
  `172.16.7.0/24` and gateway `172.16.7.1`.
- The `aihub-postgres` service (ADR-0246): pinned `postgres:16.15-alpine`,
  data checksums, `wal_level=logical` and the replication limits in
  `docker-compose.production.yml`, its own `aihub-postgres-data` volume, and
  only the loopback port `127.0.0.1:5434` published (postgres-exporter and
  the operator tunnel). Its `postgres` superuser password is a host file, not
  a Vault bundle: set `AIHUB_POSTGRES_SUPERUSER_PASSWORD_FILE` to a file owned
  `70:0` (`postgres` uid, root gid) with mode `0440` — root has no
  `DAC_OVERRIDE`, so the entrypoint reads it through the root group's read
  bit. No application
  bundle holds that password; the operator and backups reach the superuser
  only through `docker exec`. Apply minor PostgreSQL releases within 30 days;
  PostgreSQL 16 end of life is 2028-11-09.
- Until the cutover, the existing Docker network `aihub_aihub-network` with a
  healthy `aihub-db` container, which the app services still use.
- A Production Vault AppRole that can read only Production bundles, and a
  separate Sandbox AppRole that can read only Sandbox bundles when Sandbox is
  enabled.
- A Vault operator session that can provision the AIHUB bundles without using
  the runtime identity.
- A CA file trusted by Vault and a role ID plus Secret ID file for each Agent.
  The Agent needs both; a role ID and the shared Docker gateway are not enough.
- A release image in the registry, or a local Docker build.

Do not reuse the development AppRole or the development rendered snapshot.

## Pre-deployment Cosign verification gate (#1839)

Automated deployment via CD (`.github/workflows/cd.yml`) enforces cryptographic verification in the `resolve` job before VPS credentials or SSH are touched:

1. **Digest match**: The image tag's manifest digest must match the exact digest CI published and booted.
2. **Keyless image signature**: Verified via `cosign verify` against the GitHub Actions OIDC issuer (`https://token.actions.githubusercontent.com`) and workflow identity (`.github/workflows/ci.yml@refs/heads/main`).
3. **SPDX SBOM attestation**: Verified via `cosign verify-attestation --type spdxjson` ensuring the image carries the signed SBOM attestation bound to that digest.

If any verification check fails, CD aborts immediately without establishing an SSH connection or modifying host containers.

## Release approval (#2063)

The `approve` job in `cd.yml` waits for one approval from `@lengocanh2005it`
before the `deploy` job starts. The reviewer is set on the `production-release`
GitHub environment, which holds no secrets
([ADR-0267](../adr/0267-a-production-release-waits-for-one-named-human-approval-in-github.md)).
A push to `main` that passes CI leaves the deployment in "Waiting for review"
on the run page; nothing contacts the host until someone approves it. There is
exactly one approval per run, and it covers both the Production and Sandbox
tiers of that run. Self-approval is allowed; there is no wait timer. GitHub
fails a run that nobody approves within 30 days.

Do not add a reviewer to the `production` environment. CI on `main` uses it to
read the deployed revision and to publish the image, so those jobs would wait
too. If `production-release` loses its reviewer, the `approve` job fails and
nothing is deployed; restore the reviewer in the repository's environment
settings and re-run the failed job.

An operator approves with the run page button or
`gh api repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments` to
list the pending deployment, then the same endpoint with
`-f environment_ids[]=<id> -f state=approved -f comment='<reason>'`.
Rejecting uses `state=rejected`.

**Incident path.** Rollback never waits for an approval: it runs inside an
already-approved job or directly on the host with
`./scripts/ops/blue-green/blue-green-host.sh rollback <production|sandbox>`.
A run waiting for approval does not hold the `production-deploy` concurrency
group, because only the `deploy` job is in it. In an emergency, roll back on the
host and leave the waiting run unapproved, or cancel it with
`gh run cancel <run-id>`. Re-running a failed `deploy` job of an approved run
does not ask again.

**Old pending runs.** Approving a run whose revision is no longer current
`main` is safe: `deploy-target-guard.cjs` refuses a superseded target, so the
run skips instead of deploying an old revision.

**Administrator bypass.** Administrators can still bypass the environment's
rules. GitHub records the actor and revision in the environment's deployment
history; whoever bypasses must record the reason on the incident issue
before closing it. There is no automated record of the reason.

**Rehearsal.** Done on 2026-12-25; #2063 has the run and deployment ids. The
helper has no no-op rollback: `rollback` always returns the tier to the release
before its latest deployment. To repeat the rehearsal without changing
Production:

1. When both tiers run the current `main`, re-run its CD run
   (`gh run rerun <run-id>`) and confirm it waits for approval.
2. On the host, suspend the host jobs with
   `APP_DIR="$PWD" ./scripts/ops/host-jobs/install-host-jobs.sh suspend`, then
   [roll back Sandbox](#roll-back-a-blue-green-release). Do not approve the
   waiting run while the rollback is running.
3. Cancel the waiting run with `gh run cancel <run-id>`, re-run it, and approve
   it. It skips Production, deploys Sandbox, and restores the host jobs.

Nothing may merge to `main` until the last step has finished: the run would be
superseded, and the host jobs, including the hourly backup, would stay suspended
until the next release.

## Shared PostgreSQL connection budget (#560, #1589)

The last full PostgreSQL/host measurement recorded here was read-only on 2026-10-15 over SSH with `nproc`, `free -h`, `swapon --show`, and `sudo docker exec aihub-db psql`: PostgreSQL 16.15; `max_connections = 100`; `superuser_reserved_connections = 3`; `reserved_connections = 0`; `shared_buffers = 128MB`; `effective_cache_size = 4GB`; and `work_mem = 4MB`. The host reported 2 vCPUs, 7.7 GiB RAM, no swap, and 3.3 GiB available. A 2026-10-28 connection-setting check in #560 still reported 100 maximum connections, 3 superuser-reserved slots, and 0 additional reserved slots. Remeasure all server and host values before rollout; do not treat these snapshots as current capacity evidence.

The 2026-10-15 `pg_stat_activity` snapshot had 8 rows including its own query. A later #560 snapshot on 2026-10-28 had 10 client backends, one active for the inspection and nine idle. Neither is a workload peak or an application allocation.

AIHUB owner `@lengocanh2005it` accepted 20 connections of operational/monitoring headroom on 2026-10-15. Treat that and the derived 77-connection ceiling (`100 - 3 - 0 - 20`) as historical only; neither is a target under #1589. New headroom and per-app budgets remain TBD until fresh measurement and written owner approval.

Connection budgets cover every client of the shared PostgreSQL cluster. Four AIHUB applications are planned to use PgBouncer; other clients may remain direct only when each has an explicit pool maximum and an owner-approved budget. #298 documents additional cluster clients, including `speaking_app`.

Keep client and backend limits separate:

- Sum app-to-PgBouncer client pool caps across maximum replica overlap and keep the total within instance `max_client_conn`. Bound per-alias client queues with `max_db_client_connections`.
- Set `max_db_connections` on each app-specific logical database alias. This is a hard cap per alias, not a cluster-wide cap; statically verify the sum of every alias cap plus direct-client pool maxima and approved operational headroom fits under measured `max_connections` after PostgreSQL reserved slots.
- Bound the app-side _queue_ for a checked-out connection to 250 ms, and PgBouncer backend wait to 250 ms, so their sequential worst case leaves time for a saturated request to return retryable `DATABASE_UNAVAILABLE` within one second end to end. A connection that already holds its slot gets a separate 3 s budget for TCP, TLS, and authentication; charging the handshake to the 250 ms queue budget answered `503 DATABASE_UNAVAILABLE` while PostgreSQL was healthy (ADR-0088). `connectionTimeoutMillis` alone does not bound both queues. The PgBouncer alias `connect_query` initializes each PostgreSQL backend with the request `statement_timeout`, `lock_timeout`, and `idle_in_transaction_session_timeout`; the transaction-pooled client must not send those as startup parameters or use request-level session `SET`. The database-lane HTTP probe must prove server-enforced statement and lock timeouts, backend recovery, and borrower reuse (ADR-0290). Prove the combined queue case returns within one second and timed-out work does not execute later.

Before production rollout:

1. Record fresh dated PostgreSQL settings and host CPU, RAM, swap, and available memory. The shared-cluster owner must set `capacity_evidence_valid_through` in the pooler bundle; provisioning rejects it after that date. Keep `max_connections = 100` and other server settings unchanged unless workload evidence and written shared-cluster-owner approval justify a change.
2. Obtain written, dated budgets from the owners of all four AIHUB applications and every other client of the cluster, plus a newly agreed operational/monitoring reserve. Have the shared-cluster owner attest that the enumerated aliases and direct clients cover the complete client inventory; record approver, amount, evidence, and date. Unknown or unbounded direct clients block rollout.
3. Derive each application's cap from configured pool maxima and the largest supported process overlap. Include up to three AIHUB application containers during cutover; include a migration connection and any backup still running if they can overlap; include a scheduled CLI connection when it can overlap. Keep migration and CLI pools at `max = 1`; only one CLI operator command may run at a time. CD suspension drains the managed `backup-postgres.sh` job before replacing host files; include any separately started backup that can overlap. The backup holds two direct PostgreSQL sessions per database (#2451, ADR-0276): the read-only repeatable-read snapshot session and the `pg_dump` session importing it. It processes one database at a time and never overlaps itself (the backup lock), so at most two direct sessions are counted for `backup-postgres.sh`.
4. Sum each PgBouncer alias `max_db_connections`, direct-client pool maxima across their own process overlaps, configured PostgreSQL reserved slots, and approved headroom against the fresh `max_connections` measurement. Separately verify the sum of app client caps against `max_client_conn` and set bounded `max_db_client_connections` queues.
5. Route the four AIHUB runtime applications through one PgBouncer endpoint in the production Compose topology with `pool_mode = transaction`; after the ADR-0246 cutover PostgreSQL is the `aihub-postgres` service in the same Compose project, on the `backend` network. Keep migration and administrative clients on direct URLs with explicit `max = 1`. Use existing Vault secret delivery and do not add a shared static credential to Compose or source. PgBouncer aliases enforce quotas only; PostgreSQL role isolation is ADR-0246's owner/runtime roles.
6. Keep the single PgBouncer endpoint's single-point-of-failure behavior, health check, restart/rollback procedure, and HA trigger documented. Fail closed with retryable `DATABASE_UNAVAILABLE`; do not fall back to direct PostgreSQL.
7. Verify a CI integration probe with real PostgreSQL and PgBouncer, including app checkout and PgBouncer backend saturation, one-second end-to-end retry, prepared statement handling across the Prisma 8 candidate and N-1 client (`max_prepared_statements > 0`), no late query execution, and no orphan server session. Then prove approved caps, supported overlap, bounded queues, and recovery in staging before production rollout.
8. Export PgBouncer client, backend, and waiting-queue metrics and alert on them. #412 settles the thresholds after staging evidence. Keep #474's PostgreSQL connection metric/alert, verify both monitoring layers, and update `docs/reliability-maturity.md` only from measured deployed topology.

Per ADR-0246 AIHUB now has a dedicated PostgreSQL instance (`aihub-postgres`):
repeat the measurements, owner approvals, and connection budget against that
instance before the pooler rollout gate below is met. A proposed cap is not
approval to deploy the pooler.

### Approved baseline budget for `aihub-postgres` (2027-01-01; #560, #588)

On 2027-01-01, a read-only inspection of `aihub-production-aihub-postgres-1`
(`127.0.0.1:5434`, PostgreSQL 16.15 on `srv1888608`: 2 vCPUs, 7.7 GiB RAM,
3.0 GiB available, 0 swap) confirmed `max_connections = 100`,
`superuser_reserved_connections = 3`, `reserved_connections = 0` (**97 usable
non-superuser slots**), `max_wal_senders = 10`, `shared_buffers = 128MB`,
`effective_cache_size = 4GB`, and `work_mem = 4MB`. Live backends were 22 client
sessions + 2 `walsender` sessions (24 total), with `application_name` populated
on all AIHUB BE connections. `aihub-db` had zero AIHUB BE connections.

AIHUB owner `@lengocanh2005it` approved the following **initial baseline
budget** for `aihub-postgres` on **2027-01-01** (`walsender` sessions count
toward `max_connections`; #588 admission reservations are carved from existing
role caps, never added on top). Staging 50 RPS load verification and live
activation remain separate gates; adjust this table if measured load exceeds
these caps:

| Line                                                                                                                                  | Approved baseline | Notes                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------: | --------------------------------------------------- |
| Production app (`runtime` 12 + `control-plane` 6 incl. 2 admission + `control-plane-read` 2 + `email-daily-budget` 1 + `email-wal` 1) |    22 / container | Live idle observed: 9 + 1 + 1                       |
| Sandbox app (`runtime` 10 + `control-plane` 2 + `control-plane-read` 2 incl. 1 admission + `email-daily-budget` 1 + `email-wal` 1)    |    16 / container | Live idle observed: 9 + 1 + 1 + 1                   |
| `postgres-exporter` (`aihub_monitoring`)                                                                                              |                 1 | Live observed                                       |
| Migration (`scripts/cli/migrate.mjs`)                                                                                                 |                 1 | Source cap `max: 1`                                 |
| Backup (`backup-postgres.sh`)                                                                                                         |                 2 | Snapshot + `pg_dump` per database (#2451, ADR-0276) |
| Operator / scheduled CLI                                                                                                              |                 1 | Source cap `max: 1`; fail-fast lock in `cli.mjs`    |
| Unallocated operational/monitoring reserve                                                                                            |                20 | Single line                                         |

Overlap calculations against **97** usable non-superuser slots:

- 3 app containers (2 Prod + 1 Sandbox) + monitoring (1) + reserve (20) = **81 / 97** (`16` headroom)
- 2 app containers (1 Prod + 1 Sandbox) + migration (1) + backup (2) + monitoring (1) + reserve (20) = **62 / 97** (`35` headroom)
- 2 app containers (1 Prod + 1 Sandbox) + CLI (1) + monitoring (1) + reserve (20) = **60 / 97** (`37` headroom)
- Extreme 4-slot overlap (2 Prod + 2 Sandbox) + migration (1) + backup (2) + CLI (1) + monitoring (1) = **81 / 97** (`16` reserve remaining)

Safe pool-change procedure: set explicit `AIHUB_POSTGRES_POOL_MAX_*` caps and
admission reservations together, never exceed the approved row sums above,
verify `aihub_postgres_pool_{total,idle,waiting}` and `postgres-exporter`
`connections_total / max_connections < 0.80` after cutover, and revert by
unsetting the admission reservation (restoring legacy shared-pool routing) if
admission or general contention degrades.

### Request-admission pool reservation (#588)

`AIHUB_POSTGRES_ADMISSION_CONNECTIONS` reserves connections for durable API-key
and active Signed User Assertion configuration lookups. Set the Production
value and `AIHUB_SANDBOX_POSTGRES_ADMISSION_CONNECTIONS` independently; Compose
maps the latter to the canonical name in both Sandbox slots. Both are unset
by default. Do not set them before #560 records explicit approved role caps,
the per-tier reservation, supported process overlap and the monitoring proof.
The four `AIHUB_POSTGRES_POOL_MAX_*` settings must all be explicit when either
tier enables its reservation.

For each tier, find the exact URL used by authoritative Identity reads:
Production uses the control-plane writer; Sandbox uses its restricted
control-plane-read login against the Production primary. Sum only the role
caps sharing that exact URL. The admission reservation must be positive and
strictly below that sum; the general pool gets the remainder. Other URLs keep
their caps. This partitions the existing cap rather than adding another role
to the PgBouncer budget sum. Do not treat the historical defaults as an
approved allocation. Repeat #560's sizing against ADR-0246's dedicated instance.

Check `aihub_postgres_pool_total`, `aihub_postgres_pool_idle` and
`aihub_postgres_pool_waiting` for `pool="admission"` separately from the
existing general-pool labels. Readiness includes `admission-postgres` and
warms that pool even when its URL matches a general pool. Audit/owner reads
and API-key `lastUsed` writes must remain on general capacity. The local
row-lock proof is in `test/db/persistence/postgres-admission-isolation.spec.ts`.

A shared PgBouncer alias can still exhaust its backend capacity across the two
application pools; measure and reserve backend headroom before enabling this
mechanism. It does not protect against server-wide exhaustion or a row lock
that directly blocks an admission query. Unsetting the reservation restores
legacy sharing. N-1 ignores it, so rollback or mixed-version traffic loses
the isolation while retaining the existing aggregate cap; this is not a
production activation or closure approval.

### PgBouncer runtime gate and recovery

The Compose profile `database-pooler` contains one PgBouncer endpoint, its
Vault Agent, and a metrics exporter. PostgreSQL is `aihub-postgres` in the
same Compose project (ADR-0246), reachable on the `backend` network and on
loopback port 5434 for the exporter. The endpoint is a single point of failure: if it is
unavailable, pooled requests fail with retryable `DATABASE_UNAVAILABLE`; the
application does not fall back to PostgreSQL directly. Consider HA only if
staging or production evidence shows this endpoint's outage or maintenance
breaks the owner-approved availability objective, and record that decision
before changing topology.

Keep `AIHUB_DATABASE_POOLER_ENABLED=false` and the four application pool caps
unset until the full connection budget, all four application integrations,
direct-client budgets, staging overlap/load evidence, and owner approvals are
recorded. `max_connections` stays at 100. The optional
`database-pooler.json` operator bundle is validated before it is written to
Vault; the PgBouncer Agent renders its configuration and per-app credentials to
`AIHUB_PGBOUNCER_SECRETS_HOST_DIR`, separate from the application secret mount.
Create that host directory with owner UID/GID `10001` and mode `0700`. Never
place backend credentials in Compose or source.
The PgBouncer Vault role-ID path defaults to
`/srv/aihub/secrets/vault-role-id-pgbouncer`, so existing `.env.production`
files can continue loading Compose with the pooler profile disabled. Set
`AIHUB_PGBOUNCER_VAULT_ROLE_ID_FILE` and
`AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE` when the host stores those files
elsewhere.

After the rollout gate is met, start and verify the pooler profile before
enabling it for app containers:

```sh
docker compose --env-file .env.production --profile database-pooler -f docker-compose.production.yml config --quiet
docker compose --env-file .env.production --profile database-pooler -f docker-compose.production.yml up -d pgbouncer-agent pgbouncer pgbouncer-metrics
docker compose --env-file .env.production --profile database-pooler -f docker-compose.production.yml ps pgbouncer-agent pgbouncer pgbouncer-metrics
```

Confirm all three health checks pass and the PgBouncer metrics endpoint is
reachable through the restricted monitoring tunnel before setting the feature
flag and approved pool caps. Restart app containers so the runtime connection
loader selects the separate PgBouncer URLs from Vault. Migrations and operator
CLI commands continue to use direct URLs with pool maximum 1.

To recover from a pooler outage, first set
`AIHUB_DATABASE_POOLER_ENABLED=false` and restart every affected app container.
The runtime loader then selects the direct URLs already present in Vault. Verify
app health and PostgreSQL connection usage against the approved direct-client
budget before stopping the pooler profile. This is an operator rollback
procedure, not automatic fallback. Keep #1589 open until all four application
owners and the staging/production evidence are complete.

## Prepare the host

Clone the release into a dedicated directory, then create the secret mounts outside
the repository. The runtime directory must be writable by UID/GID `10001`, because
both Vault Agent and the application run as that non-root identity.

```sh
sudo install -d -o 10001 -g 10001 -m 0700 /srv/aihub/secrets/runtime
sudo install -d -o 10001 -g 10001 -m 0700 /srv/aihub/secrets/runtime-sandbox
sudo install -d -o 10001 -g 10001 -m 0700 /srv/aihub/secrets/migration
sudo install -d -o 10001 -g 10001 -m 0700 /srv/aihub/secrets/migration-sandbox
sudo install -d -o 10001 -g 10001 -m 0700 /srv/aihub/secrets/pgbouncer
# The `postgres` superuser password file (ADR-0246), readable only by the
# container's postgres user (uid 70); never a Vault bundle value.
sudo install -o 70 -m 0400 postgres-superuser-password /srv/aihub/secrets/postgres-superuser-password
sudo install -d -m 0700 /srv/aihub/secrets
sudo install -m 0600 -o 10001 -g 10001 vault-ca.pem /srv/aihub/secrets/vault-ca.pem
sudo install -m 0600 -o 10001 -g 10001 vault-role-id /srv/aihub/secrets/vault-role-id
sudo install -m 0600 -o 10001 -g 10001 vault-secret-id /srv/aihub/secrets/vault-secret-id
sudo install -m 0600 -o 10001 -g 10001 vault-role-id-sandbox /srv/aihub/secrets/vault-role-id-sandbox
sudo docker network create --driver bridge --subnet 172.16.7.0/24 --gateway 172.16.7.1 aihub-production_backend
cp .env.production.example .env.production
chmod 600 .env.production
```

Set hostnames, Vault address, file paths, provider URLs, and ordinary storage
configuration in `.env.production`. `AIHUB_RUNTIME_SECRETS_HOST_DIR` points to
the Production rendered directory; `VAULT_ROLE_ID_FILE` and
`VAULT_SECRET_ID_FILE` point to the Agent's two credential files.
`AIHUB_SANDBOX_RUNTIME_SECRETS_HOST_DIR` and `VAULT_SANDBOX_ROLE_ID_FILE` point
to the Sandbox directory and role ID file.
Production and Sandbox each receive their own downstream credentials,
database/Redis URLs, User Access JWT key, SeaweedFS credentials, and MFA/email
encryption keys from their matching Agent. None of those secret values belong
in `.env.production`.

Set `CUSTOMER_WEB_BASE_URL` to the production Customer Web HTTPS URL. Set the
separate `CUSTOMER_WEB_SANDBOX_BASE_URL` only when a sandbox Customer Web is
deployed. Until then, the API-only sandbox may leave it blank and keeps
token-only emails. Both URLs may include a path prefix, but must not include
credentials, a query, or a fragment.

`AIHUB_PRODUCTION_HOST` and `AIHUB_TRUSTED_PROXY_IP` are required. The trusted
proxy value must be the immediate nginx peer address. Set
`AIHUB_TRUSTED_PROXY_IP=172.16.7.1` in `.env.production`. The shared `backend`
network is external so Compose cannot try to replace it while Production,
Sandbox, and Vault Agent are attached; create it once with the subnet and
gateway above. Before any rollout, the blue-green helper checks its actual
subnet and gateway and checks that the runtime value matches. Production and
Sandbox use the same backend gateway. The separate external database network is
not trusted. Staging must set the exact proxy peer for its own deployment. The
app validates this value as an IP literal and has no hard-coded fallback. CI
rejects a runtime value or external network name that differs from the pinned
AIHUB values.

Setting `AIHUB_SANDBOX_ENABLED=true` and the sandbox host/organization allowlist enables
the isolated Compose profile; the connection bundle supplies its database and
Redis URLs. Serving the hostname is a separate nginx change described in
[The public edge](#the-public-edge). Leaving the sandbox flag false keeps the
sandbox host and container absent.

### Production access for an Organization

A Self-serve Organization is created with Production monthly request quota `0`,
which means no Production access: every Production graded request answers
`403 PRODUCTION_ACCESS_REQUIRED` (ADR-0271). Sandbox is separate and keeps its
own dispatch ceilings. The quota is not deployment configuration, so no
environment variable can change it.

Grant Production access by raising the Organization's quota with
`org:set-terms`. It is a control-plane command: open the tunnel and define
`operator_cli` as in [Sandbox provisioning](sandbox-provisioning.md), then
preview the change:

```sh
operator_cli org:set-terms --target production --dry-run true \
  --org <org_id> --actor <you> --monthly-quota <new quota> --hard-stop true
```

Then repeat it without `--dry-run true`. The preview repeats the input; it does
not read the Organization.

| Option             | Value                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| `--monthly-quota`  | `0` for no Production access, a number, or `none` for no ceiling         |
| `--hard-stop`      | `true` or `false`                                                        |
| `--rate-limit-rpm` | A positive integer                                                       |
| `--max-concurrent` | A positive integer                                                       |
| `--entitlements`   | The whole list, comma-separated: an entitlement you leave out is removed |

- Name at least one option. Terms you do not name stay as they are.
- `--actor` is your own active AIHUB User Account. The change records one
  `organization.terms_changed` audit event, which the Organization's owners and
  admins can read. It names the changed terms, never their values
  ([ADR-0044](../adr/0044-organization-suspension-boundary.md)).
- The command prints each old and new value. Keep that output in the ticket:
  nothing else records the value that was replaced.
- With the Production `REDIS_URL` set, the next request uses the new terms.
  Without it, or when the purge fails, the command says so and the change can
  take up to 60 seconds. Running it again retries the purge.
- To keep the Sandbox standing grant, include `sandbox_standing` in
  `--entitlements`. To add one entitlement, use `org:grant-entitlement` instead.
- A billing month is capped with the quota and Hard stop held when it is read or
  closed ([ADR-0260](../adr/0260-hard-stop-caps-the-bill-and-the-quota-gate-is-best-effort.md)),
  so a change also applies to usage from earlier in the month.
- `--monthly-quota 0` removes Production access again.
- Setting a quota again in a month in which it was `none` can leave the live
  counter short; see [After a quota change](quota-reconciliation.md#after-a-quota-change).

To review the existing Self-serve Organizations, largest quota first:

```sql
SELECT o.id, o.monthly_request_quota, o.hard_stop_on_quota, o.created_at
  FROM organizations o
 WHERE o.created_by_user_account_id IS NOT NULL
 ORDER BY o.monthly_request_quota DESC NULLS LAST, o.created_at;
```

A Self-serve Organization is one an AIHUB User Account created, so it carries
`created_by_user_account_id`; operator-provisioned Organizations leave it null
and are not part of this review. Recognised ones keep an explicit quota; the
rest are set to `0` with the command above, one at a time.

Point the gateway at AIHUB's own PostgreSQL (ADR-0246) over the `backend`
network; until the cutover below, the URLs still name the shared `aihub-db`.
Each tier has two logins (Q2): an owner role that owns the schema and runs
migrations (`aihub_production_owner`, `aihub_sandbox_owner`) and a runtime
role with DML only — no DDL, no TRUNCATE (`aihub_production_runtime`,
`aihub_sandbox_runtime`). The runtime bundle's `url`/`sandbox_url` is the
runtime role; the separate `database-migration` bundle (see below) holds the
owner role and is mounted only by `migrate`/`migrate-sandbox`.

Create the roles, databases and grants once with the provisioning script
`ops/postgres/provision-roles.sql`, run as the `postgres` superuser through
`docker exec` with each password passed as a `psql` variable (the file holds
no secret). It creates the four tier roles and the narrow logins below,
creates `aihub`/`aihub_sandbox` owned by their owner roles, and sets runtime
grants with `ALTER DEFAULT PRIVILEGES FOR ROLE <owner>`; Prisma migrations
never name a role. Re-run it after a migration adds a table or a column the
narrow logins need. On `organization_audit_events` and `usage_records` the
runtime role keeps only `INSERT`/`SELECT` (Q9, #393): audit redaction and
usage pruning call the owner-run `SECURITY DEFINER` functions
`redact_account_audit_events` and `prune_expired_usage_records` instead.

Store the URL-encoded production and sandbox URLs, plus the Sandbox
read-only control-plane URL, in the operator-only Vault bundles. The Sandbox
identity connection uses the production PostgreSQL primary under a restricted
login, as required by [ADR-0056](../adr/0056-customer-sandbox-test-tier.md) and
[ADR-0182](../adr/0182-security-reads-use-postgres-writer.md). Point its
direct and PgBouncer URLs at that primary. The provisioning script creates
the reader role on the production database with only the columns needed for
Sandbox admission, authentication and End-User erasure
(`aihub_sandbox_reader`, Q14) — the
grant set it applies is:

```sql
CREATE ROLE aihub_sandbox_reader LOGIN;
GRANT CONNECT ON DATABASE aihub TO aihub_sandbox_reader;
GRANT USAGE ON SCHEMA public TO aihub_sandbox_reader;
GRANT SELECT (id, status, entitlements, rate_limit_rpm, max_concurrent,
              monthly_request_quota, hard_stop_on_quota, created_by_user_account_id)
  ON organizations TO aihub_sandbox_reader;
GRANT SELECT (id, organization_id, key_hash, status, scopes,
              allowed_environments, expires_at, last_used_at),
      UPDATE (last_used_at)
  ON api_keys TO aihub_sandbox_reader;
GRANT SELECT (trial_user_id) ON api_keys TO aihub_sandbox_reader;
GRANT SELECT (organization_id, issuer, jwks_url, public_keys_jwks,
              allowed_algorithms, max_assertion_ttl_seconds, status,
              jwks_cache_version)
  ON organization_identity_configs TO aihub_sandbox_reader;
-- End-User erasure fence and Sandbox steps; row policies limit the updates
-- to Sandbox steps (migration 0115, ADR-0231).
GRANT SELECT (operation_id, organization_id, end_user_id, status,
              fence_started_at, created_at, completed_at),
      UPDATE (status, completed_at, updated_at)
  ON end_user_erasure_workflows TO aihub_sandbox_reader;
GRANT SELECT,
      UPDATE (status, attempts, last_error_code, completion_evidence, cursor,
              claim_token, claimed_by, lease_expires_at, not_before, updated_at)
  ON end_user_erasure_steps TO aihub_sandbox_reader;
```

Set the role password interactively with `\password aihub_sandbox_reader`;
store the production and Sandbox URLs in their respective credential
directories, then provision each directory to its own Vault path:

```json
// production/database.json (runtime role)
{"url":"postgresql://aihub_production_runtime:<password>@aihub-postgres:5432/aihub","email_send_budget_url":"postgresql://aihub_email_budget:<password>@aihub-postgres:5432/aihub","email_wal_url":"postgresql://aihub_email_wal_production:<password>@aihub-postgres:5432/aihub"}
// sandbox/database.json (runtime role; Production fields are absent)
{"sandbox_url":"postgresql://aihub_sandbox_runtime:<password>@aihub-postgres:5432/aihub_sandbox","sandbox_control_plane_read_url":"postgresql://aihub_sandbox_reader:<password>@aihub-postgres:5432/aihub","email_send_budget_url":"postgresql://aihub_email_budget:<password>@aihub-postgres:5432/aihub","sandbox_email_wal_url":"postgresql://aihub_email_wal_sandbox:<password>@aihub-postgres:5432/aihub_sandbox"}
// production/database-migration.json (owner role, migration bundle only)
{"url":"postgresql://aihub_production_owner:<password>@aihub-postgres:5432/aihub"}
// sandbox/database-migration.json (owner role, migration bundle only)
{"sandbox_url":"postgresql://aihub_sandbox_owner:<password>@aihub-postgres:5432/aihub_sandbox"}
// production/redis.json
{"url":"redis://:<password>@redis-production:6379/0"}
// sandbox/redis.json
{"sandbox_url":"redis://:<password>@redis-sandbox:6379/1"}
// production/email-limits.json, written to secret/aihub/shared/email-limits
{"email_send_budget_url":"postgresql://aihub_email_budget:<password>@aihub-postgres:5432/aihub","email_send_rate_url":"redis://aihub_email_limiter:<password>@redis-production:6379/2"}
```

The application reads only its tier's URLs from Vault Agent at startup; neither
URL is passed through Compose interpolation. The migration bundle is rendered
by the same Agent into its own host directory
(`AIHUB_MIGRATION_SECRETS_HOST_DIR` / `AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR`)
and only `migrate`/`migrate-sandbox` mount it (Q15): the migration entrypoint
fails closed when the owner URL file is missing instead of falling back to a
runtime URL. Provision the `database-migration` bundle **before** deploying
the release that renders it — the Agent health check requires the rendered
file, and blue-green runs `migrate` on every deploy. Until the cutover its
URL names the login that runs migrations on the current live instance; at
cutover it is repointed to the owner role on `aihub-postgres`. Both tiers read the one
`email_send_rate_url` from the shared path, so Production and Sandbox share
the account limiter. The Sandbox database credentials must be valid only for
their Sandbox data stores; each Redis password is valid only for its own
instance (ADR-0245).

The email daily budget URL in both database bundles is the same shared
Production database, authenticated with a dedicated login. After migration
0044 creates the table in Production, provision a login that can connect to
aihub and grant only:

```sql
GRANT CONNECT ON DATABASE aihub TO aihub_email_budget;
GRANT USAGE ON SCHEMA public TO aihub_email_budget;
GRANT SELECT, INSERT, UPDATE ON email_daily_send_budgets TO aihub_email_budget;
```

The Sandbox database URL remains scoped to aihub_sandbox. Set the same
AIHUB_EMAIL_DAILY_SEND_BUDGET in both app deployments after checking the account
daily and monthly limits in the email-outbox runbook. Keep deployment held
until both Vault bundles point to the shared budget database and migration 0044
has run against Production.

The `email_wal_url` and `sandbox_email_wal_url` fields use separate direct
PostgreSQL replication logins (`LOGIN REPLICATION`, `CONNECT`, and `pg_monitor`)
and bypass PgBouncer. Provision PostgreSQL logical decoding, the empty
publication, and the scope-specific slot before deploying an image that emits
WAL messages;
follow [email-outbox](email-outbox.md#logical-wal-consumer) for the exact setup
and lost-slot recovery steps.

Speaking sample audio is stored in SeaweedFS. Keep `SEAWEEDFS_ENDPOINT_URL`
(`https://s3.wispace.app`), `SEAWEEDFS_BUCKET` (`aihub-speaking-samples`), and
the SeaweedFS credentials in the runtime secret bundle. To create the bucket
and upload the normalized sample set from an operator workstation, use the
repository script without committing credentials:

```powershell
$env:SEAWEEDFS_ACCESS_KEY_ID = '<access-key>'
$env:SEAWEEDFS_SECRET_ACCESS_KEY = '<secret-key>'
node scripts/cli/upload-speaking-audio.mjs --source E:\audios
Remove-Item Env:\SEAWEEDFS_ACCESS_KEY_ID, Env:\SEAWEEDFS_SECRET_ACCESS_KEY
```

User Account Avatars (ADR-0068) live in their own bucket, named by
`SEAWEEDFS_USER_ASSET_BUCKET` (for example `aihub-user-assets`). It has no
default and never falls back to the Speaking sample bucket: while it is unset,
the Avatar routes answer `503 AVATAR_STORAGE_UNAVAILABLE` and nothing else is
affected. Create the bucket with the same SeaweedFS credentials and set the
variable before deploying.

The value must be exactly the bucket of that runtime scope: `aihub-user-assets`
in Production and `aihub-sandbox-user-assets` in Sandbox. Any other name leaves
the adapter unconfigured, so the Avatar routes answer `503
AVATAR_STORAGE_UNAVAILABLE`. When a shared S3 client is configured, startup
also logs `event=avatar_storage_bucket_not_owned`. Without a shared client,
Avatar storage remains unavailable and that event is not logged. The guard is
what keeps a mis-mapped Sandbox from sweeping a Production bucket.

The Sandbox deployment needs its own Avatar bucket, named by
`SEAWEEDFS_SANDBOX_USER_ASSET_BUCKET` (for example
`aihub-sandbox-user-assets`). Production and Sandbox keep their Avatar records
in different databases, so a shared bucket would make each deployment's sweep
treat the other's live Avatars as orphans and delete them. While the variable
is unset, Sandbox Avatar routes answer `503 AVATAR_STORAGE_UNAVAILABLE`, and
Sandbox never falls back to the production bucket. The Sandbox bucket needs the
same anonymous read-only grant as the production one.

Speaking Audio uploads use separate private buckets, `aihub-speaking-recordings`
and `aihub-sandbox-speaking-recordings`, configured through
`SEAWEEDFS_AUDIO_ASSET_BUCKET` and
`SEAWEEDFS_SANDBOX_AUDIO_ASSET_BUCKET`. Both buckets were created on the VPS on
2026-10-04. Anonymous list, read of a temporary probe object, write, and delete
each returned `403` against both local S3 buckets; anonymous bucket listing
through `https://s3.wispace.app` also returned `403` for both. No public policy
was applied.

Set each environment's exact bucket variable when deploying #207. Upload and
cleanup operations fail closed when the selected environment's bucket name or
SeaweedFS credentials are unavailable; they never use the sample or Avatar
buckets.

Avatars are published, not signed (ADR-0069). Each Avatar bucket must allow
anonymous **read of objects only**: no anonymous list, write, or delete. That is
a per-bucket S3 policy set through the S3 API with the existing SeaweedFS
identity; the host's `s3.json` is not touched. Create the bucket and apply the
policy once per bucket (on 2026-10-02 this was done for `aihub-user-assets` and
`aihub-sandbox-user-assets`):

```python
import json, boto3

s3 = boto3.client("s3", endpoint_url="http://127.0.0.1:8333",
                  aws_access_key_id=..., aws_secret_access_key=...)
bucket = "aihub-user-assets"  # and aihub-sandbox-user-assets
s3.create_bucket(Bucket=bucket)
s3.put_bucket_policy(Bucket=bucket, Policy=json.dumps({
    "Version": "2012-10-17",
    "Statement": [{
        "Sid": "PublicReadGetObject", "Effect": "Allow", "Principal": "*",
        "Action": "s3:GetObject", "Resource": f"arn:aws:s3:::{bucket}/*",
    }],
}))
```

Run it on the SeaweedFS host against the local S3 port, with the identity's
credentials read from the host's secret store, never typed into a shell history
or committed. Until a bucket carries the policy, its Avatar images answer `403`
and the Customer Web shows its fallback. Check the grant from a client outside
the AIHUB network, without credentials, against an uploaded probe object that
you delete afterwards:

- `GET https://s3.wispace.app/<bucket>/<an Avatar object key>` answers `200`
  with the image's `Content-Type` and `Cache-Control: public, max-age=3600`;
- `GET https://s3.wispace.app/<bucket>/` (a bucket listing) answers `403`;
- an anonymous `PUT` and `DELETE` of an object answer `403`;
- a Speaking sample object in `aihub-speaking-samples` still answers `403`.

Both Avatar buckets passed every check on 2026-10-02, including the
`Cache-Control` header (ADR-0069). If it is ever missing from the first
response, record that in ADR-0069: the one-hour cache bound then depends on
browser heuristics. An upload must be
completed within one hour; a completion older than that answers `404` and
deletes the object.

### Writing Task 1 chart storage

Create separate Production and Sandbox staging/public buckets:
`aihub-writing-chart-staging`, `aihub-writing-charts`,
`aihub-sandbox-writing-chart-staging`, and `aihub-sandbox-writing-charts`.
Set the matching `SEAWEEDFS_*_CHART_*_BUCKET` values in `.env.production`;
Compose maps Sandbox values into the Sandbox app. Set
`AIHUB_CHART_PUBLIC_BASE_URL` and `AIHUB_SANDBOX_CHART_PUBLIC_BASE_URL` to
`https://s3.wispace.app`. The adapter adds the selected public bucket and object
key to the URL, so Production and Sandbox remain isolated at
`/aihub-writing-charts/` and `/aihub-sandbox-writing-charts/`. Upload creation
fails closed until its selected bucket names and public origin match the
environment.

Keep both staging buckets private. Configure their S3 CORS rules for the exact
deployed Customer Web origins (`CUSTOMER_WEB_BASE_URL` and
`CUSTOMER_WEB_SANDBOX_BASE_URL`), allow `POST` and the `Content-Type` request
header, and do not enable credentials. The public buckets allow anonymous
`GetObject` only: no list, write, or delete. The shared S3 host routes bucket
paths to SeaweedFS; bucket policies keep staging private and restrict anonymous
access to the two public buckets. Keep public writes and deletes under the AIHUB
storage identity.

Before public rollout, verify from outside the host that a published object is
readable at its shared-host bucket URL, an incomplete staging object and bucket
listing return `403`, and anonymous writes and deletes on public buckets return
`403`. Verify a browser `POST` from each configured Customer Web origin
succeeds. Completed objects in either public bucket are intentionally readable
by anyone with the URL; staging remains private. Bucket policies and CORS
settings are deployment gates; source changes do not provision them.

Before enabling public chart rollout, also publish the AIHUB-controlled abuse
report contact selected by the operations/support owner. The contact is a
business value from ADR-0100; do not invent or publish a placeholder. The
response target is one business day for triage and a response to the reporter,
not a promise that public access or every outside copy will be removed in that
time.

### Writing iframe bundle

The Writing iframe bundle is built in `AiHub-Frontend` and stored at
`embed/writing-micro/<version>/` in `SEAWEEDFS_WRITING_EMBED_BUCKET`. A published
version is immutable: publish a change under a new version, never over an old
one ([ADR-0254](../adr/0254-persist-writing-practice-history-behind-an-embedded-iframe.md)
decision 26). From bundle `1.1.0` onward, `index.html` sits at the root of that
directory and every other asset sits under `<version>/`; `index.html` is served
with `Cache-Control: no-store` (`no-store, no-transform` in session mode) and
versioned assets are served with `Cache-Control: public, max-age=31536000, immutable`.

`AIHUB_WRITING_EMBED_BUNDLE_VERSION` in `.env.production` pins both tiers. To try
a version in Sandbox first, set `AIHUB_SANDBOX_WRITING_EMBED_BUNDLE_VERSION` and
leave the shared pin alone. After Sandbox acceptance, move the shared pin to that
version and empty the Sandbox one, so Sandbox follows Production again. A changed
pin applies when the app container is recreated. Each process caches immutable
bundle files (including `index.html`, up to 4 MiB per cached file, 64 files, and
16 MiB total) in memory after the first read and limits `/embed/` requests to 8
active plus 392 queued for at most 7 s before answering retryable
`503 SERVICE_OVERLOADED` with `Retry-After`; the 400 in-flight capacity matches
nginx's `/embed/` `limit_conn 400` (ADR-0283 decision 19).

#### Rolling back the bundle

1. Restore the previous version string in `AIHUB_WRITING_EMBED_BUNDLE_VERSION`
   (both tiers) or `AIHUB_SANDBOX_WRITING_EMBED_BUNDLE_VERSION` (Sandbox only;
   leaving it empty returns Sandbox to the shared pin). No rebuild and no
   re-upload are needed because published directories stay in
   `SEAWEEDFS_WRITING_EMBED_BUCKET`.
2. Recreate the active app container(s) for that tier (`app` / `app-slot-b` for
   Production, `app-sandbox` / `app-sandbox-slot-b` for Sandbox, with the
   matching Compose profile) or run a blue-green deploy so the new pin is read.
   Rolling back the bundle never changes the protocol version (`v1` stays `v1`).

**Effect on open iframes and sessions.**

- An iframe that is already open keeps running the JS and CSS files it already
  loaded in memory.
- Reloading the iframe fetches `index.html` again from the newly pinned version,
  which references that version's `./<version>/` assets.
- Active sessions are stored in PostgreSQL (`writing_embed_sessions` in the
  tier's runtime database), and grade limits are tracked in
  `writing_embed_grade_reservations`. Repinning or rolling back the bundle does
  not delete, expire, or invalidate any open session or reservation.

**Rolling back to a bundle before `1.2.0` (or `1.1.0`).**

- Bundles before `1.2.0` (`1.0.0`, `1.1.0`, `1.1.1`, `1.1.2`) have no session
  mode: `main.ts` ignores `mode=session` and `#token=...`. A session URL opened
  or reloaded against one of those bundles sends `ready` to its parent and waits
  indefinitely on `"Waiting for the practice item…"` because nothing sends
  `init`; the fragment token is never read or sent.
- Before pinning a tier back to a bundle older than `1.2.0`, set
  `AIHUB_WRITING_EMBED_SESSIONS_ENABLED=false` (Production) or
  `AIHUB_SANDBOX_WRITING_EMBED_SESSIONS_ENABLED=false` (Sandbox) and recreate
  the container so `POST /v2/ielts/writing/embed-sessions` stops issuing session
  URLs (`403 FORBIDDEN`) and the entry route serves `connect-src 'none'`.
- Bundle `1.2.0` supports session loading and objective attempt submission only;
  in-iframe writing grading (`short_writing` / `long_writing`) and question
  image fetching require `1.3.0` or later.
- Bundles before `1.1.0` lack the `./<version>/` asset layout and standalone
  Long Writing support. Because assets under `/embed/writing-micro/v1/` are
  served with `immutable` caching, browsers or CDNs can keep serving cached
  pre-`1.1.0` files after a repin.

### Sweeping Speaking Audio upload orphans

`speaking:audio-upload-sweep` removes rejected uploads and incomplete intents
whose one-hour expiry passed at least 24 hours ago. It also deletes an accepted
audio asset after its 30-day retention deadline. Cleanup deletes the exact
published key, any still-pending staging key, and then the durable record. A
live publication lease keeps an asset out of the sweep. A missing object is an
idempotent success; failed deletion keeps the record for the next retry.

The managed `speaking-upload-sweep` job runs it daily at 04:20 UTC for each
enabled deployment, with a 30-minute limit per deployment, and logs one summary
line per deployment to `~/aihub-speaking-upload-sweep.log`. To see what a run
would remove without removing anything, run the wrapper's dry run:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh speaking-upload-sweep --dry-run true
```

Each invocation uses that deployment's database and environment-specific
bucket. It prints one
JSON line containing only `scanned`, `eligible`, `deleted`, `failed`, and
`dryRun`; it never prints an object key or End-User ID. Any failed delete makes
the command exit non-zero so the next scheduled run can retry it.

### Sweeping orphaned Avatar objects

Avatar clients upload to the private `aihub-user-asset-staging` bucket in
Production and `aihub-sandbox-user-asset-staging` in Sandbox. Create both
before releasing this version and leave anonymous access disabled; a missing
or public staging bucket makes Avatar uploads fail with a storage error. The
optional `SEAWEEDFS_USER_ASSET_STAGING_BUCKET` override is mapped per tier by
deployment configuration. Completion copies accepted objects into the
existing public Avatar bucket.

Objects that were uploaded but never completed, or whose immediate delete
failed, are removed by `avatar:sweep`. It lists the Avatar prefix, keeps every
object that an Avatar record names, and deletes the rest once they are older
than **24 hours** by the storage server's own last-modified time. It touches
only keys of the exact form
`users/usr_<ULID>/avatar/ava_<ULID>/original`; any other key is left alone and
counted as unrecognised. The one-hour completion window and the 24-hour grace
leave a 23-hour gap in which an object can neither be completed nor swept, so
the two can never act on the same object. Both are constants in the code, not
settings.

Run it once a day for each deployment, like `usage:prune`, after its bucket
setting exists. **Run it with `--dry-run true` first** and check the summary
before the CD-managed daily schedule runs it:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh avatar-sweep --dry-run true
```

The wrapper resolves both active services and uses
`scripts/runtime/runtime-entrypoint.mjs` to load the runtime secrets before
dispatching the command. It records each tier's dry-run summary in the Avatar
log.

CD installs the versioned host wrapper and its managed crontab entries after it
has checked the active release. The daily `avatar-sweep` job runs the Avatar
sweep for each enabled deployment at 03:30 UTC. It resolves the active
blue-green services for every run, logs one summary line per command and
deployment, and exits non-zero if any command fails. The installation
preserves unrelated crontab entries; do not edit the AIHUB managed block by
hand. After reviewing the dry-run summaries, run the actual sweep through
`./scripts/ops/host-jobs/host-scheduled-job.sh avatar-sweep`; it enforces a 30-minute
deadline per deployment and the nonblocking same-job lock.

It prints one JSON line of counts for both bucket sweeps and never an object
key. The public sweep keeps record-named objects; the staging sweep deletes
exact-layout objects past the 24-hour grace without consulting records.
Unknown-age objects and keys outside the Avatar layout are kept. It exits
non-zero when a public or staging delete failed, or when the bucket, the
storage credentials, or the database is not configured, in which case it has
deleted nothing. Alert on a non-zero exit and on a missed run for either
container.

One run also refuses to act when it would delete more than 2,000 objects, or
more than half of the objects it listed once that listing reaches 500: it
deletes nothing, reports `ceilingExceeded: true`, and exits non-zero, because
that share means the bucket or the record set is not the one this deployment
expects. A dry run reports the same field together with `"runtime_scope"` and
aggregate counts, and exits zero, so an operator can review a legitimate
backlog. The Speaking Audio upload sweep also caps planned object-key deletion
attempts at 2,000, budgeting two keys for each intent or accepted asset and one
for each reservation. An over-limit run exits non-zero.

### Bounding Avatar uploads at the S3 ingress

ADR-0199 bounds the Avatar upload body at the existing storage ingress rather
than at completion. The shared S3 ingress is operator-owned:
`/etc/nginx/nginx.conf` includes `/etc/nginx/sites-enabled/*`, and the HTTPS
`server_name s3.wispace.app` in `/etc/nginx/sites-enabled/s3.wispace.app`
proxies `location /` to `http://127.0.0.1:8333` with `client_max_body_size
500M`. That file is not deployed by CD and is not one of the AIHUB virtual
hosts; changing it is a separate operator change.

[`ops/nginx/s3-wispace-avatar-upload-limit.conf`](../../ops/nginx/s3-wispace-avatar-upload-limit.conf)
is the reviewed fragment for that server block. It matches only the two default
Avatar staging buckets, sets `client_max_body_size 2097152`, keeps the observed
`proxy_pass`, `Host`, and forwarding headers, and answers the oversized upload
with a `413` the three deployed Customer Web origins can read. Every other
bucket keeps the server's `500M` policy, and the ACME, `/seaweed/`, and
`/healthz` locations keep their own blocks because the fragment's `location`
regex matches none of them.

The fragment sets `proxy_request_buffering on` and `proxy_intercept_errors off`
itself rather than inheriting them, so a parent `http` or `server` block cannot
change what the Avatar location does. With buffering on, nginx reads the whole
request body before it contacts the upstream, so a body over the ceiling is
rejected while it is still being received and never reaches SeaweedFS; a
rejected or truncated upload therefore creates no staging object. nginx spools
the body to a temporary file past its small `client_body_buffer_size` and
removes it on rejection. Do not remove those two directives or flip either
value: `proxy_request_buffering off` lets an incomplete or oversized body stream
to SeaweedFS, and `proxy_intercept_errors on` would replace SeaweedFS's own
`413` responses.

If a deployment sets `SEAWEEDFS_USER_ASSET_STAGING_BUCKET`, its bucket name
replaces one of the two defaults and the fragment must list that exact name.
The variable reaches the container as a plain environment value, and Compose
maps `SEAWEEDFS_SANDBOX_USER_ASSET_STAGING_BUCKET` into the Sandbox container
under that name. Container names are Compose slot dependent and must not be
assumed, so resolve the active running container from the validated vhost
upstream with the same rules `ops/status.sh` already applies: one nginx
upstream per vhost (loopback TCP or a Unix socket), the one AIHUB container
that publishes it or carries the Compose service named by that socket, and a
refusal when zero or more than one candidate matches. `ops/status.sh` applies
that rule and fails the tier when it cannot, so run it first and stop unless
both tiers report a state. Its status line names neither the upstream nor the
container id. The existing blue-green status command resolves the active slot
from the same single upstream and names the Compose service, and the one
running container carrying that service label is the container:

```sh
active_service() {
  local lines
  lines="$(APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status \
    | sed -n "s/^$1 active_slot=[ab] sha=[^ ]* service=//p")" || return 1
  [ "$(printf '%s\n' "$lines" | sed '/^$/d' | wc -l)" -eq 1 ] || return 1
  printf '%s\n' "$lines"
}
container_for_service() {
  local ids
  [ -n "$1" ] || return 1
  ids="$(sudo -n docker ps --quiet \
    --filter "label=com.docker.compose.service=$1" \
    --filter 'label=org.opencontainers.image.source=https://github.com/AiHub-Ecosystem/aihub-be')" || return 1
  [ "$(printf '%s\n' "$ids" | sed '/^$/d' | wc -l)" -eq 1 ] || return 1
  printf '%s\n' "$ids"
}
prod_container="$(container_for_service "$(active_service production)")" || prod_container=
sandbox_container="$(container_for_service "$(active_service sandbox)")" || sandbox_container=
```

An empty value is a failed lookup, not an absent override: a tier with no
active service line, a service with no running container, or a service with
more than one candidate stops the install. Then read the one variable from
that container with a single `docker inspect` over `Config.Env`. It exits
non-zero when the container cannot be read, prints nothing when the variable
is absent or empty, and never prints another environment value:

```sh
bucket_override() {
  sudo -n docker inspect "$1" --format \
    '{{range .Config.Env}}{{if eq (index (split . "=") 0) "SEAWEEDFS_USER_ASSET_STAGING_BUCKET"}}{{join (slice (split . "=") 1) "="}}{{end}}{{end}}'
}
bucket_override "$prod_container"     # non-zero exit is a failed lookup
bucket_override "$sandbox_container"
```

Read the configured Customer Web origin from the active Sandbox container the
same way; an inspection error or an empty value is a failed lookup:

```sh
customer_web_origin="$(sudo -n docker inspect "$sandbox_container" --format \
  '{{range .Config.Env}}{{if eq (index (split . "=") 0) "CUSTOMER_WEB_BASE_URL"}}{{join (slice (split . "=") 1) "="}}{{end}}{{end}}')" || {
  echo "Sandbox Customer Web origin lookup failed; stop" >&2
  exit 1
}
[ -n "$customer_web_origin" ] || {
  echo "Sandbox Customer Web origin is unset; stop" >&2
  exit 1
}
printf 'Configured Sandbox Customer Web origin: %s\n' "$customer_web_origin"
```

Treat a non-zero exit as `lookup-failed`: the container could not be read, so
do not assume a default and do not install. An empty value (exit zero) means
`unset`, so the tier uses its default staging bucket. A bucket name means the
operator must add exactly that literal name to the fragment's `location ~`
alternation before installing, and keep it when a later release changes the
override.

Before installation, compare the Sandbox `CUSTOMER_WEB_BASE_URL` from the
active Sandbox container with the recorded storage preflight evidence. For
each intended Customer Web origin, confirm the storage preflight for the
Sandbox bucket returns that exact `Access-Control-Allow-Origin`, `Vary: Origin`,
and the required method and headers. The observed origins are
`https://aihubproduction.com`, `https://www.aihubproduction.com`, and
`https://sandbox.aihubproduction.com`; the last is the Sandbox API vhost, not
a browser application. Stop if the configured Customer Web origin is missing
from the observed allowed origins or the storage preflight differs. Do not
broaden or reflect origins on the host: update the checked-in fragment's exact
reviewed allowlist, preserve these observed matches, run its local spec, and
install that reviewed artifact only after the origin/preflight parity is
confirmed.

Install one tier at a time, Sandbox first. Production is only enabled after the
Sandbox evidence below is recorded and a separate rollout is authorized. The
Sandbox step edits the vhost (to add the include) and the snippet; the
Production step edits only the snippet. Each tier therefore has its own
rollback, and the Sandbox rollback must not be reused for Production.

Name both effective buckets first, using the value read above or the tier
default when it printed nothing. Stop if they are equal: one alternation cannot
bound two tiers that share a bucket.

```sh
prod_bucket=aihub-user-asset-staging          # or the resolved Production value
sandbox_bucket=aihub-sandbox-user-asset-staging   # or the resolved Sandbox value
bucket_name='^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'
for bucket in "$prod_bucket" "$sandbox_bucket"; do
  [[ "$bucket" =~ $bucket_name ]] || {
    echo "unexpected staging bucket name: $bucket" >&2
    exit 1
  }
done
[ "$prod_bucket" != "$sandbox_bucket" ] || {
  echo "both tiers use bucket $prod_bucket; the ingress cannot isolate them" >&2
  exit 1
}
```

An S3 bucket name is DNS-style, so escaping `.` in the nginx regex is the only
quoting it needs. Back up the vhost and install the reviewed fragment:

```sh
sandbox_stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
sandbox_vhost_backup="/root/s3.wispace.app.sandbox.$sandbox_stamp"
sudo test ! -e "$sandbox_vhost_backup" &&
  sudo cp -a /etc/nginx/sites-enabled/s3.wispace.app "$sandbox_vhost_backup" &&
  sudo test -s "$sandbox_vhost_backup" || {
    echo "Sandbox vhost backup failed; stop before editing nginx" >&2
    exit 1
  }
printf 'Sandbox vhost backup: %s\n' "$sandbox_vhost_backup"
sudo install -d -o root -g root -m 0755 /etc/nginx/snippets
sudo install -o root -g root -m 0644 \
  ops/nginx/s3-wispace-avatar-upload-limit.conf \
  /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf
```

Then edit the installed copy by hand and replace its single `location ~` line
with one that names only the Sandbox bucket. Nothing else in the file changes.
The default bucket needs no quoting:

```nginx
location ~ ^/aihub-sandbox-user-asset-staging/ {
```

A dotted override keeps each dot escaped in the regex, so `example.avatar` is
written `example\.avatar`; an unescaped dot would also match `exampleXavatar`:

```nginx
location ~ ^/example\.avatar/ {
```

Confirm the file still has exactly one `location ~` line and that it names
only the Sandbox bucket before adding the include:

```sh
sudo grep -c '^location ~ ' /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf   # must print 1
sudo sed -n '/^location ~ /p' /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf
```

Insert one include inside the HTTPS `s3.wispace.app` server block, after its
`location /` block and before the server's closing brace:

```nginx
include /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf;
```

After adding the include, require both validation and reload to succeed before
saving the Sandbox-only snippet backup. If either fails, run the Sandbox
rollback below before doing anything else:

```sh
if sudo nginx -t && sudo systemctl reload nginx; then
  sandbox_snippet_backup="/root/s3-wispace-avatar-upload-limit.sandbox.$sandbox_stamp"
  sudo cp -a /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf \
    "$sandbox_snippet_backup" && sudo test -s "$sandbox_snippet_backup" || {
      echo "Sandbox snippet backup failed; run Sandbox rollback now" >&2
      exit 1
    }
  printf 'Sandbox-only snippet backup: %s\n' "$sandbox_snippet_backup"
else
  echo "Sandbox validation or reload failed; run Sandbox rollback now" >&2
  exit 1
fi
```

Record the exact Sandbox backup paths printed above and set
`$sandbox_vhost_backup` to that recorded vhost path before rollback; do not reuse
a Production backup or infer a path from an old timestamp. Sandbox rollback is only valid
before Production is enabled. If Production has been enabled, roll it back
first. Restore and successfully reload the original vhost before removing the
snippet; if restore, validation, or reload fails, leave the snippet in place
and stop for operator repair:

```sh
sudo cp -a "${sandbox_vhost_backup:?set the exact recorded Sandbox vhost backup}" \
  /etc/nginx/sites-enabled/s3.wispace.app &&
  sudo nginx -t && sudo systemctl reload nginx || {
    echo "Sandbox restore did not validate and reload; keep the snippet and stop" >&2
    exit 1
  }
sudo rm -f /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf || {
  echo "the original vhost is restored; snippet cleanup remains" >&2
  exit 1
}
```

Provider-backed Sandbox verification must use an authorized Customer Web
session whose requests demonstrably target the Sandbox API and its private
staging bucket. Separately record these outcomes:

- A valid Avatar upload completes through private staging and completion; use
  authenticated object metadata reads to confirm the staging object has the
  expected `Content-Length`. Separately confirm an unauthenticated read of
  that existing staged object is denied and that no public bytes are available
  before completion. The authenticated metadata read establishes existence and
  size; an anonymous `403` does not.
- The deployment's approved bounded verification confirms a complete body at
  exactly 2,097,152 bytes is accepted with `Content-Length`, and separately
  confirms a chunked body at that exact limit is accepted. Confirm the resulting
  object exists with an authenticated metadata read and records that exact size;
  verify completion and publication separately. For each transfer mode, confirm
  a body one byte over the ceiling returns `413`.
- An ingress rejection returns `413`; immediately use an authenticated metadata
  read for that test object, before completion or cleanup, and confirm it is
  absent. Do not use anonymous reads as the absence check.
- Record sanitized ingress evidence that request-body processing remained
  bounded and the rejected request did not reach the storage handler: correlate
  the controlled upload's progress and rejection status with ingress-side
  received/spooled byte counts or equivalent operator telemetry. Record only
  elapsed time, status, and aggregate byte counts; never log or retain grants,
  query strings, raw bodies, object keys, or credentials.

From the actual configured Customer Web origin, verify in the browser that the
ingress-generated `413` is readable by the app. Check that the browser Origin
exactly matches the same origin accepted by the storage preflight and that the
response carries that exact `Access-Control-Allow-Origin` and `Vary: Origin`.
Also retain separate HTTP checks for the three previously observed origins;
they do not substitute for the configured Customer Web browser check. Confirm
an unrelated bucket keeps its larger body policy and the ACME, `/seaweed/`, and
`/healthz` routes keep their existing handlers.

Only after that evidence is recorded and a separate rollout is authorized,
enable Production. It changes only the snippet, so the vhost and its include
stay as they are. Re-state both bucket names, take a fresh Production stamp,
and save the current validated Sandbox-only snippet at a distinct path before
widening it. Check the copy succeeded and is non-empty; this path is not the
original Sandbox vhost backup:

First resolve Production's configured `CUSTOMER_WEB_BASE_URL` from its active
container and repeat the storage preflight and browser-origin parity check for
that origin. Stop on any mismatch; the installed allowlist must be the exact
reviewed set used by both tiers.

```sh
prod_bucket=aihub-user-asset-staging          # or the resolved Production value
sandbox_bucket=aihub-sandbox-user-asset-staging   # or the resolved Sandbox value
production_stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
production_sandbox_snippet_backup="/root/s3-wispace-avatar-upload-limit.sandbox-before-production.$production_stamp"
sudo test ! -e "$production_sandbox_snippet_backup" &&
sudo cp -a /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf \
  "$production_sandbox_snippet_backup" && sudo test -s "$production_sandbox_snippet_backup" || {
    echo "Production rollback backup failed; stop before widening the snippet" >&2
    exit 1
  }
printf 'Pre-Production Sandbox-only snippet backup: %s\n' \
  "$production_sandbox_snippet_backup"
```

Edit that one `location ~` line again so its alternation lists both buckets,
with the same per-bucket dot escaping, then confirm it and reload:

```nginx
location ~ ^/(?:aihub-user-asset-staging|aihub-sandbox-user-asset-staging)/ {
```

```sh
sudo grep -c '^location ~ ' /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf   # must print 1
sudo sed -n '/^location ~ /p' /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf
if ! sudo nginx -t || ! sudo systemctl reload nginx; then
  echo "Production validation or reload failed; restore the saved Sandbox-only snippet now" >&2
  exit 1
fi
```

Repeat the same checks from the Production Customer Web origin. Roll
Production back by restoring the snippet backup taken at the start of this
step, which holds the validated Sandbox-only alternation, and reloading. The
vhost still includes the snippet, so nginx keeps loading and the Sandbox limit
stays in force:

```sh
sudo cp -a "${production_sandbox_snippet_backup:?set the exact recorded pre-Production snippet backup}" \
  /etc/nginx/snippets/s3-wispace-avatar-upload-limit.conf &&
  sudo nginx -t && sudo systemctl reload nginx || {
    echo "Production rollback did not restore, validate, and reload; stop for operator repair" >&2
    exit 1
  }
```

The fragment is checked in CI against a local nginx and a stub S3 upstream:
`test/ops/avatar-upload-limit.spec.sh` proves the exact ceiling, chunked
rejection, that no rejected or incomplete body reaches the upstream, the exact
signed request target and `Host`, the preserved routes, the readable `413`, and
that an upstream `413` is not rewritten, with a hostile parent that inherits
buffering off and error interception on. Those are local checks. The
provider-backed Sandbox evidence ADR-0199 requires is still outstanding, and the
ceiling is not enforced on the live host until this change is installed.

#### Recovering a backlog that trips the safety ceiling

When the dry-run counts describe a real backlog, drain it with a separate
manual command; the daily `avatar-sweep` schedule does not change. Confirm the
reported `runtime_scope` belongs to the deployment you intend to drain, then
repeat for that deployment:

```sh
docker compose exec -T <active-service> node scripts/runtime/runtime-entrypoint.mjs \
  --timeout-seconds 1800 scripts/cli/cli.mjs avatar:recover \
  --target production --reviewed true
```

Use `--target sandbox` for the Sandbox service. The command refuses to start
without both the exact `--target` and `--reviewed true`. Each pass lists and
deletes at most 500 objects, applies the same age, layout, and record checks,
and writes its cursor to `aihub-avatar-recovery-<scope>.json` in the
container's temporary directory (mode 0600). It prints one JSON line with
`"status":"partial"` or `"status":"completed"`, committed counts, and failed
counts; it never prints object keys. Keep rerunning the same command until the
line says `completed`. A failed delete makes the command exit non-zero and
keeps the cursor on the last settled object, so the failed key is re-listed and
retried. Do not redeploy between passes: a new container does not carry the
state file, and an empty state is treated as a fresh review rather than a
resumed one.

### MFA keyring maintenance

Follow [MFA rotation](vault-runtime-secrets.md#mfa-keyring-rotation) for the full
distribute-before-switch sequence, re-sealing, rollback, and 365-day backup
retention rule. This is a manual operator operation, not a scheduled sweep.
Resolve the actual active services with
`APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status`; do not assume
slot A is serving. The Production service is `app` or `app-slot-b`; Sandbox is
`app-sandbox` or `app-sandbox-slot-b`.

Run `scripts/cli/cli.mjs mfa:key-status --deployment production` and
`scripts/cli/cli.mjs mfa:reseal --target <current-key-id> --deployment production`
through `node scripts/runtime/runtime-entrypoint.mjs --timeout-seconds 1800`
inside the active Production service. Repeat both commands from the active
Sandbox service with `--deployment sandbox`. The runtime connection file wins
over an inherited `DATABASE_URL`: Production resolves direct `database.url`,
Sandbox direct `database.sandbox_url`. These MFA commands deliberately do not
use the control-plane connection; both runtime databases can contain factors.
Read and confirm the `operator_cli_target` line before relying on the result.
The rotation runbook contains the complete Compose invocations.

At startup, `mfa_keyring_loaded` reports only `current_key_id` and
`loaded_key_ids`. A missing historical key does not gate startup. Affected TOTP
proofs return retryable `503 AUTH_MFA_UNAVAILABLE`; Recovery Codes remain usable.
`mfa_seed_unreadable` names the key ID and failure kind (`unknown_key`,
`malformed`, or `unreadable`). `aihub_auth_mfa_seed_failures_total` has those
labels, with at most 32 distinct key-ID labels plus `_other` per process;
invalid log IDs become `_invalid`. Use the log to locate a key folded into
`_other`; no diagnostic includes seed data or ciphertext.

### Sweeping Writing Task 1 chart uploads

Before enabling the managed schedule, inspect eligible records with a dry run:

```sh
./scripts/ops/host-jobs/host-scheduled-job.sh chart-upload-sweep --dry-run true
```

The managed job runs every 15 minutes for each enabled deployment. Published
objects become eligible 24 hours after publication; incomplete staging objects
become eligible 24 hours after their one-hour intent expires. Deletion happens
on the first successful sweep after the deadline. The wrapper logs per-tier
counts to `~/aihub-writing-chart-upload-sweep.log`; alert on a non-zero exit or
a missed run. The sweep deletes object bytes before its durable row, so failed
storage deletion remains retryable.

### Responding to reported Writing Task 1 charts

The revocation path was verified in Production and Sandbox on 2026-10-19
under revision `acec82358f38168b08f0740aa45425c7e1549341`.
On 2026-10-19, `ops/status.sh` reported both environments running
revision `92f5d9d5d1e42b921a4c15f51d8d24ef9973ec7e` with healthy containers,
`/health` and `/ready` returning 200, and zero restarts or errors.
Use `ops/status.sh <commit-sha>` to verify the current deployed revision.
The provider URL-fetch security gate for public chart rollout (#376) was met on
2027-01-02 (ADR-0084).

1. Receive reports through the published AIHUB-controlled contact at
   [lengocanhpyne363@gmail.com](mailto:lengocanhpyne363@gmail.com). Triage and
   respond to the reporter within one business day. Keep the raw report in its
   controlled intake channel; do not copy it or chart bytes into an operator
   command or audit record.
2. Identify the chart from its public URL. Accept only HTTPS URLs on
   `s3.wispace.app` whose path names the Production
   `aihub-writing-charts` or Sandbox `aihub-sandbox-writing-charts` bucket and
   the exact published chart object. Refer URLs outside these AIHUB-controlled
   buckets to the responsible party; AIHUB cannot revoke those objects. Once
   the report is substantiated and the chart is in scope, initiate revocation
   promptly.
3. Preview the command, then repeat it without `--dry-run true` after
   confirming the printed target:

   ```sh
   bun run cli writing:chart-revoke --url <public-url> \
     --actor <active-operator-username> --target production --dry-run true
   bun run cli writing:chart-revoke --url <public-url> \
     --actor <active-operator-username> --target production
   ```

   For a Sandbox database, use `--target sandbox` in both commands. Run the
   command from that environment's operator host with its operator credentials.
   The credentials authorize execution; `--actor` identifies the active AIHUB
   account for audit and grants no privilege by itself. The revocation audit
   stores `actor_source: self_declared_operator` with that account, making its
   provenance explicit without authenticating the typed username.

4. Read the result as two separate facts: whether the origin object was
   deleted or already absent, and whether the public edge stopped serving it.
   The edge probe checks the public GET path with a bounded one-byte Range
   request and cancels the body after headers arrive. If the edge still returns
   the object, the result is propagation pending; recheck and escalate if it
   remains public beyond the measured bound. The command must work when the
   15-minute expiry sweep has already removed the database row.

   The request event also fences the upload from publishing again (#1206).
   From then on, completion, refresh, and lookup answer `NOT_FOUND` for the
   asset. A publisher that has already written the object removes it itself.
   The command deletes every key a publication of the asset could have
   written: the public key and the attempt's own generation key under
   `writing-charts/<asset>/published/<generation>`, which is where a
   publication writes before it copies to the public key.
   `publicationPending: true` means a publication began within the last 30
   seconds, or an object write ended without a known outcome and may still
   land at the origin, so the revocation cannot yet be reported complete.
   Rerun the same command after 30 seconds and expect `publicationPending:
false`. If the edge serves the object again after a run reported
   `origin: deleted` and `publicationPending: false`, that is a new origin
   write, not propagation: rerun the command and escalate. A stale edge copy
   instead shows up as `propagationPending: true` on the run that deleted the
   origin object. To tell the two apart, compare what the origin holds now
   with an `s3.wispace.app` GET of the exact key: a key present at the origin
   is a new write, a key absent there but served by the edge is propagation.

5. The per-environment internal audit appends a request event before deletion,
   then a completion event with the result. It records asset ID, operator
   account, timestamp, and phase without the report, URL, or image bytes. If
   the CLI says the outcome is unconfirmed, the request event remains; after
   database recovery, rerun the same URL and actor because deletion is
   idempotent. Events are immutable during the
   24-month retention period and removed only by the managed per-environment
   `usage:prune` job at 02:30 UTC when expired.

#### Public-edge verification record (#816, 2026-10-19)

Each bucket was tested with a synthetic 67-byte PNG. Full public GETs from a
host outside the app VPS returned 200 OK; both responses had Content-Type:
image/png, Content-Length: 67, Connection: keep-alive, Accept-Ranges: bytes,
Cache-Control: public, max-age=300, must-revalidate, and Content-Disposition:
inline. Neither response had Age or Via.

Production at 07:18:45 UTC returned these headers:

    Server: nginx/1.28.3 (Ubuntu)
    Date: Mon, 19 Oct 2026 07:18:45 GMT
    Content-Type: image/png
    Content-Length: 67
    Connection: keep-alive
    Accept-Ranges: bytes
    Cache-Control: public, max-age=300, must-revalidate
    Content-Disposition: inline
    Etag: "17b3e19593efeb4c09a755092de9d245"
    Last-Modified: Mon, 19 Oct 2026 07:18:20 GMT
    Seaweed-X-Amz-ETag: 17b3e19593efeb4c09a755092de9d245
    Seaweed-X-Amz-Owner: wispace
    Vary: Origin
    X-Amz-Request-Id: 18DFDD24836410533F61F59D

Sandbox at 07:04:58 UTC returned these headers:

    Server: nginx/1.28.3 (Ubuntu)
    Date: Mon, 19 Oct 2026 07:04:58 GMT
    Content-Type: image/png
    Content-Length: 67
    Connection: keep-alive
    Accept-Ranges: bytes
    Cache-Control: public, max-age=300, must-revalidate
    Content-Disposition: inline
    Etag: "da5e4f2edeb4158738826d6c56be2cf9"
    Last-Modified: Mon, 19 Oct 2026 07:04:36 GMT
    Seaweed-X-Amz-ETag: da5e4f2edeb4158738826d6c56be2cf9
    Seaweed-X-Amz-Owner: wispace
    Vary: Origin

The environment-specific CLI deleted each object and recorded origin=deleted,
edge=not_serving, and status=404 in its internal audit. Independent public
GETs returned 404 by 07:06:43 UTC for Sandbox (12 seconds after completion)
and 07:19:24 UTC for Production (22 seconds after completion). The Production
URL then remained 404 for 30 checks at 10-second intervals from 07:20:01 to
07:25:08 UTC. The Sandbox URL remained 404 for 29 checks over five minutes
from 07:09:41 to 07:14:45 UTC. No stale 2xx response was observed; the longest
measured time to an independent 404 was 22 seconds after CLI completion.
Escalate if a deleted object still returns 2xx five minutes after origin
deletion. These are observed results for the tested paths, not a guarantee
about copies outside AIHUB's control.

### Disabling an abusive account and ending its sessions

When responding to an abusive, compromised, or credential-leaked User Account (#367):

1. **Disable the account**:
   Sets the account status to `disabled` and revokes every active Refresh Session (`refresh_tokens`), active Web Session (`web_sessions`), open Email Verification Token (`email_verification_tokens`), and open Password Reset Token (`password_reset_tokens`) in one atomic transaction. Next Bearer requests and session refreshes are refused immediately.

   ```sh
   bun run cli user:disable --user <id-or-username> \
     --actor <active-operator-username> --target production --dry-run true
   bun run cli user:disable --user <id-or-username> \
     --actor <active-operator-username> --target production
   ```

2. **Restore an account**:
   Restores a disabled account back to `active`. It leaves all previously revoked sessions and tokens revoked (they must sign in afresh). Pre-disable User Access JWTs carry an accepted residual window of at most 15 minutes bounded by original expiry (ADR-0158). It refuses an account that is not `disabled`: a closed account cannot be restored, and a `pending_verification` account must verify its email (ADR-0210).

   ```sh
   bun run cli user:restore --user <id-or-username> \
     --actor <active-operator-username> --target production --dry-run true
   bun run cli user:restore --user <id-or-username> \
     --actor <active-operator-username> --target production
   ```

3. **Revoke all Refresh Sessions (incident key rotation)**:
   Revokes every active Refresh Session across all accounts. Used alongside emergency User Access JWT key rotation ([incident response](incident-response.md#containment-levers)) to force every client to re-authenticate.

   ```sh
   bun run cli session:revoke-all-refresh \
     --actor <active-operator-username> --target production --dry-run true
   bun run cli session:revoke-all-refresh \
     --actor <active-operator-username> --target production
   ```

Both commands append an immutable audit record to `user_account_status_audits` naming the Operator actor, target account, action, and timestamp.

### Closing a User Account

Before running identity erasure, finish the rollout and drain older API
processes and notification jobs. Invitation creation and notice enqueue must
use the locking protocol shipped with erasure. Apply the same requirement
after a rollback before resuming erasure.

Account closure is terminal ([ADR-0209](../adr/0209-user-account-closure.md),
[ADR-0210](../adr/0210-account-closure-releases-memberships.md)). In one
transaction it sets the account `closed`, ends every session and open token,
and disables every membership, writing a `membership.disabled` event with
`cause: account_closure` in each Organization's trail. `user:disable` and
`user:restore` refuse a closed account. After the closure transaction commits,
`user:close` starts identity erasure ([ADR-0213](../adr/0213-resumable-user-account-erasure.md)).

Use `--reason subject_request` when the person asked, through any channel,
and `--reason operator_decision` otherwise. Always preview first: the dry run
executes the closure and rolls it back, so it reports what a real run would
revoke and which Organizations block it.

```sh
bun run cli user:close --user <id-or-username> \
  --actor <active-operator-username> --reason subject_request \
  --target production --dry-run true
docker compose exec -T <active-service> node scripts/runtime/runtime-entrypoint.mjs \
  --timeout-seconds 180 scripts/cli/cli.mjs user:close --user <id-or-username> \
  --actor <active-operator-username> --reason subject_request \
  --target production
```

The command refuses, changes nothing, and exits non-zero when the account is
the only owner of an Organization (it names each one) or is the operator's
own. The person transfers ownership first; for a suspended Organization, see
[Restore rehearsal and restore](#restore-rehearsal-and-restore). Closing an
already closed account reports it and records nothing.

If erasure is incomplete, the account stays closed and the command reports the
account ID and the status of each store. Once the failed store is available or
the dispatch lease ends, resume using that ID. Run `user:close` from the active
Production service. Run `user:erase` from the active service in the tier that
committed the closure so the CLI uses that tier's runtime database, Vault Agent
outbox keyring including retained key versions, and Avatar bucket (#2214).

For a Sandbox self-closure, choose its active Sandbox service and
`--target sandbox`. For a Production closure, choose the active Production
service and `--target production`. Preview first, review the account ID,
connected database, runtime scope and Avatar bucket, then run erasure with the
same target. Supply the explicit review confirmation on both calls.

```sh
docker compose exec -T <active-service> node scripts/runtime/runtime-entrypoint.mjs \
  --timeout-seconds 180 scripts/cli/cli.mjs user:erase --user <account-id> \
  --target <production-or-sandbox> --reviewed true --dry-run true
docker compose exec -T <active-service> node scripts/runtime/runtime-entrypoint.mjs \
  --timeout-seconds 180 scripts/cli/cli.mjs user:erase --user <account-id> \
  --target <production-or-sandbox> --reviewed true
```

The CLI exits nonzero while any store reports `in progress` or `failed`. The
canonical email stays reserved until the cleanup that depends on it is confirmed.
Queued-email erasure is resumable: each attempt examines at most one
100-row page of requests owned by the account (or legacy rows with no owner)
and records the last examined ID in the `email_delivery_requests` step's
completion evidence. A step left `unresolved` with `outbox_busy` resumes from
that cursor on the next `user:erase`. A timeout or unreadable outbox leaves the
step incomplete; it never reports the account erased. Ownership is written
`user_account_id` for account, verification, reset, MFA and password-change
messages; invitations and notifications keep their existing correlation and
payload checks. The cursor and status are the only retained evidence: no
address, token or payload body is logged.

To inspect durable erasure progress without changing anything, run
`user:erasure-status` from the same tier service. It needs no `--reviewed`,
loads no outbox keyring and contacts no object storage, and prints only the
workflow status and per-step status, attempts, last error code and lease
state — never an email, username, claim or evidence payload. `user:erase`
remains the resume command.

```sh
docker compose exec -T <active-service> node scripts/runtime/runtime-entrypoint.mjs \
  --timeout-seconds 60 scripts/cli/cli.mjs user:erasure-status \
  --user <account-id> --target <production-or-sandbox>
```

`user:erase` selects `DATABASE_URL`, including when a control-plane URL is
configured. It refuses a missing or mismatched runtime scope, a mismatched
target, and an unset or foreign Avatar bucket before any mutation. Preview
validates the target configuration without contacting S3 or decrypting mail.
Execution loads the outbox keyring and storage credentials before erasure.
Network failures and unavailable retained outbox keys appear in the per-store
results. Restore the dependency or retained key version in the same service's
configuration and retry. Avoid exposing secret values in incident logs.

Customer Web self-closure returns `202` when the closure transaction committed
and the shared erasure pass is incomplete. Look for `account_erasure_incomplete`
with `user_account_id`, `request_id`, and any per-store outcomes. If the process
stopped before logging the result, recover the same account ID from the
`user_account.closed` status audit using the request ID or the incident time
range. For a time-range lookup, filter for `actor_source = 'authenticated_user'`
and `reason = 'subject_request'`. Query the runtime database of that tier
(`aihub_sandbox` or `aihub`) using a read-only SQL session. With a known request
ID, use its exact value in place of the incident time predicates below.

```sql
SELECT user_account_id, request_id, occurred_at
FROM user_account_status_audits
WHERE action = 'user_account.closed'
  AND actor_source = 'authenticated_user'
  AND reason = 'subject_request'
  AND occurred_at >= TIMESTAMPTZ '<incident-start-UTC>'
  AND occurred_at < TIMESTAMPTZ '<incident-end-UTC>'
ORDER BY occurred_at, user_account_id;
```

Take `user_account_id` from the matching audit and run `user:erase` as above
from that same tier. Retry any incomplete stores until the command confirms
completion. The account remains permanently closed throughout recovery.
Deploy the [closure confirmation reader](email-outbox.md#credential-expiry-alerts-other-cancellations-do-not)
before releasing the route that queues the email. The writer also requires
Customer Web DPoP to be active in `verify` or `enforce` mode (ADR-0176).

#### Organization Audit redaction (#653)

After deployment, confirm the expected revision with
[the deployed state check](#checking-deployed-state) and verify that the previous
app slots have stopped. The updated writer records ownership transfers without
copying the actor's username. The `organization_audit_labels` result from
`user:erase` includes redaction of the historical transfer detail.

From the deployed revision's checkout, run the backfill as the approved database
operator. Use the Production writer (`db=aihub`) and the Sandbox writer
(`db=aihub_sandbox`) if it has its own Organization Audit Events. Each invocation
commits at most 250 redactions and reports only counts. It also clears any
membership target labels left by an older writer after the target closed.

```bash
: "${vps:?set vps to the approved database host SSH target}"
: "${db:?set db to aihub or aihub_sandbox}"
case "$db" in aihub|aihub_sandbox) ;; *) exit 1 ;; esac
ssh "$vps" "sudo -n docker exec -i aihub-production-aihub-postgres-1 psql -X -w -U postgres -d $db -v ON_ERROR_STOP=1" \
  < scripts/ops/account-audit-redaction/backfill.sql
```

Repeat until the remaining count below is zero. A batch can skip rows locked
by another transaction. If a batch updates zero but the count is positive,
wait for those transactions to finish and rerun. Record the deployed SHA,
database, and aggregate counts as rollout evidence.

```bash
ssh "$vps" "sudo -n docker exec -i aihub-production-aihub-postgres-1 psql -X -w -U postgres -d $db -v ON_ERROR_STOP=1" \
  < scripts/ops/account-audit-redaction/verify.sql
```

An older image can write the legacy key after rollback. After redeploying the
updated writer, drain the old slots again and repeat the backfill and count.

#### Avatar erasure (#652)

After rollout, drain older Avatar upload handlers before using this step so
admitted requests serialize with closure and erasure. Run it from the active
service in the closure's tier with that tier's Avatar bucket credentials. The step reports
`avatar` independently from identity erasure. It checks up to 20 objects and
uses a 20-second storage deadline per pass. Retry with the same account ID on
`in progress` or `failed`.

An interrupted public PUT can leave an `avatar_pending_publications` row.
If retries stay `in progress`, check the retained markers for the account's
exact Avatar prefix. Before clearing a marker, coordinate with the storage
operator to drain or terminate the outstanding origin write and verify it can
no longer write the exact key. After that confirmation, remove only the
settled marker in the same environment and run `user:erase` again. A timeout
or a single HEAD returning 404 does not establish that an outstanding write
has settled.

For rollout evidence, publish a synthetic test account's Avatar and record the
public GET result and its `Cache-Control` header. Close and erase that account.
Use an authenticated S3 `HeadObject` against that tier's origin to confirm
the recorded key returns `NotFound` or HTTP 404. Also GET the original public
URL from a fresh client without a cached copy and confirm it no longer returns
the image. The response policy is `Cache-Control: public, max-age=3600`, so a
compliant cache can keep an image fresh for up to one hour from its last
successful response.

### Scheduled operator jobs

Each mutating CLI preflights its actual database and reports the connected
host, port, database name, and resolved deployment. A Production mutation
requires `--target production`; the CLI rejects a mismatched target before
dispatch. The scheduled wrapper supplies the matching target for every job it
launches that mutates state, so the Production and Sandbox passes cannot
inherit one another's confirmation. For a manual mutation, preview with
`--dry-run true` and verify the reported target. Then repeat with the same
target and without the dry-run flag.

The versioned schedule is [`ops/host-jobs/aihub.crontab`](../../ops/host-jobs/aihub.crontab).
CD stages the installer at a temporary candidate path, suspends the managed
AIHUB crontab block, and waits for already-running current and legacy AIHUB
host jobs to finish (maximum 15 minutes) before syncing shared helpers or
deploying. This prevents a running job from invoking a helper while CD replaces
it, or an old wrapper from running against a newly active image. Unrelated
crontab entries continue to run. After deployment, CD checks the active tier
revisions and only proceeds when every active tier runs the target revision.
It smoke-tests the staged wrapper against every active tier, installs the
wrapper, smokes the installed wrapper, then enables and verifies the managed
schedule.
CD keeps the schedule suspended whenever active tiers run mixed revisions.
The installed wrapper must not dispatch jobs across a release gap because its
commands and helper files may not match the tier image. A retry resumes the
valid saved suspension, finishes the rollout, then installs the schedule when
all active tiers match the target revision.

When CD or a manual rollback suspends the schedule, the host immediately writes
`aihub_host_jobs_suspended{reason="deployment"} 1` to
`~/.aihub-host-job-metrics/host-jobs-suspended.prom`. A mixed-revision outcome
changes the reason to `mixed_revisions` while preserving the suspension time.
Prometheus raises `AIHUBHostJobsSuspended` before the next scheduled job can be
missed. Check the alert or read the metric file on the host. Resolve the
deployment first, then retry CD; a successful restore or install clears the
metric. To restore manually, confirm there is no pending blue-green recovery and
the active tiers have the intended revision, then run
`APP_DIR=<deployment-dir> ./scripts/ops/host-jobs/install-host-jobs.sh restore`.
Manual restore and recovery after a failed deploy keep unrelated jobs as they
are now, including additions, edits and removals made during suspension. If the
crontab changed, restore appends only the saved AIHUB block and legacy AIHUB
jobs. A newly created unrelated crontab stays in place.

Coordinate with other crontab writers before restoring. The installer rechecks
the live crontab before writing and verifies the result, but another writer can
still race the replacement. On damaged state, conflicting AIHUB entries or a
failed check, inspect `crontab -l` and `.aihub-host-jobs-state/crontab` privately.
Resolve conflicting entries, confirm the active revisions again and retry.
Keep the backup until recovery succeeds. Never install the full backup by hand.

If deployment-file synchronization fails after the pause, CD restores the
previous Compose file and host deployment helper, then checks active tier
revisions before restoring the AIHUB jobs. It keeps the schedule suspended
when revisions remain mixed. If recovery cannot be confirmed, the saved crontab
remains in `.aihub-host-jobs-state/` for operator recovery.

The installer replaces only the `AIHUB MANAGED JOBS` block, preserves unrelated
entries, and removes old hand-installed AIHUB wrapper lines. Unknown active
revisions or a failed smoke leave AIHUB jobs suspended. A pending recovery
record is preserved and continues to block later deployments; CD can resume
jobs only when the staged wrapper passes against every active tier. The saved
crontab stays in `.aihub-host-jobs-state/`; after following the #289 recovery
procedure, restore it with
`APP_DIR=<deployment-dir> ./scripts/ops/host-jobs/install-host-jobs.sh restore`.
Promotion or crontab verification failures restore the pre-promotion wrapper
and template while keeping the schedule suspended.

The schedule uses the VPS's UTC clock:

- `quota` reconciles at 02:00;
- `prune` runs at 02:30, after reconciliation;
- `report` runs at 5 minutes past each hour for the preceding UTC hour;
- `ttl-audit` runs at 01:45 daily;
- `avatar-sweep` runs `avatar:sweep` at 03:30 daily.
- `chart-upload-sweep` runs `writing:chart-upload-sweep` at 10, 25, 40, and
  55 minutes past each hour.
- `speaking-upload-sweep` runs `speaking:audio-upload-sweep` at 04:20 daily.
- `notification-sweep` runs `notifications:sweep` at 01:15 daily, recording
  API keys that expire within 14 days and queueing their email (ADR-0120).
- `registration-sweep` runs `registrations:sweep` at 01:35 daily, deleting
  registrations that stayed unverified for seven days
  ([Pending registration expiry](#pending-registration-expiry), ADR-0123).
- `idempotency-cleanup` runs `idempotency:cleanup` at 02:50 daily, deleting
  expired idempotency records and expired Writing embed sessions in bounded
  batches (#1486, #2594).

`scripts/ci/cleanup-commands-scheduled.spec.ts` fails when a sweep, prune, or
cleanup command is neither in this schedule nor listed there as manual with a
reason, so a new one cannot be added and forgotten.

To check that a job's last run succeeded, read its newest lines in its log. A
successful run logs one line per enabled deployment with `exit=0` followed by
the command's summary. A `skipped` or `deferred` line (which names no
deployment), a deployment line without `exit=0`, or no line since the
deployment, or no line since the
scheduled time means it did not run to completion.

Prometheus watches the same outcome without anyone reading the log: each
scheduled run records its success or failure for the node exporter, and
`AIHUBScheduledJobFailed` and `AIHUBScheduledJobMissed` alert on a failed run
and on a run that did not succeed in time
([Scheduled jobs](aihub-observability.md#scheduled-jobs), #291).

| Job                                     | Log file                                 |
| --------------------------------------- | ---------------------------------------- |
| `quota`, `prune`, `report`, `ttl-audit` | `~/aihub-ops-job.log`                    |
| `notification-sweep`                    | `~/aihub-ops-job.log`                    |
| `registration-sweep`                    | `~/aihub-ops-job.log`                    |
| `idempotency-cleanup`                   | `~/aihub-ops-job.log`                    |
| `avatar-sweep`                          | `~/aihub-avatar-sweep.log`               |
| `chart-upload-sweep`                    | `~/aihub-writing-chart-upload-sweep.log` |
| `speaking-upload-sweep`                 | `~/aihub-speaking-upload-sweep.log`      |

```sh
grep -E ' prune ' ~/aihub-ops-job.log | tail -n 3
```

No two jobs start in the same minute, and `host-scheduled-job.spec.sh` fails
when a schedule change makes two start together. Two jobs started in the same
minute race for the host lock. Ordinary cron runs do not retry a deferral: from
2026-10-15 to 2026-10-17 a sweep every 15 minutes made the nightly `prune` lose
on two nights in a row.

Each CLI invocation has a hard deadline per enabled deployment. Production and
Sandbox each get the full limit; a failure or timeout in Production is logged
and does not prevent the Sandbox invocation.

| Job                     | Per-deployment limit |
| ----------------------- | -------------------: |
| `quota`                 |           15 minutes |
| `prune`                 |           30 minutes |
| `report`                |            3 minutes |
| `ttl-audit`             |           15 minutes |
| `avatar-sweep`          |           30 minutes |
| `chart-upload-sweep`    |           30 minutes |
| `speaking-upload-sweep` |           30 minutes |
| `notification-sweep`    |           15 minutes |
| `registration-sweep`    |           15 minutes |
| `idempotency-cleanup`   |           15 minutes |

The wrapper also caps deployment-status lookup at 30 seconds. The in-container
CLI stops at its listed deadline; if Docker exec has not returned 15 seconds
later, the wrapper terminates that client, with a further 5-second kill grace.
It holds a nonblocking per-job `flock` and one host-wide job lock across both
deployments. A second invocation of the same job logs
`skipped reason=already_running` and exits without starting a command. A
different job that finds the host lock held logs
`deferred reason=host_job_active` and exits non-zero. Only the daily catch-up
worker retries lock contention. For ordinary cron runs, rerun the deferred
job manually. Rerun a missed report window with explicit `--from` and
`--to` timestamps. Locks release automatically when the wrapper exits. The VPS
needs `flock` (util-linux) and `timeout` (coreutils).

This bounds concurrent maintenance jobs to one; it does not measure API grading
headroom while a job runs. Record the representative grading-plus-maintenance
latency, Postgres pool wait, CPU, and memory results before treating the
capacity gate in #495 as complete. The repeatable grading benchmark is tracked
in #327.

For every run the wrapper reads the validated blue-green status and invokes the
active service in each enabled deployment. It fails closed on missing,
ambiguous, or unsupported routing; only a Sandbox deployment reported as
disabled is skipped. It detaches stdin, appends one success summary line per
command and tier to the existing operator or Avatar sweep log, and writes at
most the last 50 stderr lines for a failed command. Cron redirects wrapper
output because the wrapper owns its log. A non-zero exit or a missing scheduled
success must alert. Start a scheduled job manually through the same wrapper to
retain its timeout, locks, and per-deployment logging. `report` accepts an
optional explicit window with `report --from <UTC-start> --to <UTC-end>`; without
one, it reports the previous UTC hour. If the wrapper defers a scheduled
report because another job is active, rerun the original hour with explicit
timestamps.

The `redis:ttl-audit` command scans `aihub:*` and exits non-zero if an expiring
key has no TTL. It prints aggregate counts only, never Redis key names. The
persistent `aihub:v1:jwks-generation:*` invalidation fences are counted
separately because they must not expire and make a purged JWKS cache entry
current again. To run the scheduled TTL audit manually, use
`./scripts/ops/host-jobs/host-scheduled-job.sh ttl-audit`; it has a 15-minute limit and
shares the same-job lock. `report` computes `--from` and `--to` as the start of
the previous and current UTC hours, so `to` is never in the future.

The wrappers currently use `docker compose exec` against the active serving
services. Moving jobs into one-shot containers belongs to #433; time limits and
overlap locks belong to #495. Before the first scheduled `prune`, the database
was backed up with `pg_dump -Fc` and the command was run by hand in each
container (`deleted: 0`, nothing was 13 months old).
The Compose file creates AIHUB's own PostgreSQL service and volume
(`aihub-postgres`, ADR-0246). Verify it before starting the gateway:

```sh
docker compose --env-file .env.production -f docker-compose.production.yml up -d --no-deps aihub-postgres
docker inspect --format '{{.State.Health.Status}}' aihub-production-aihub-postgres-1
```

Each Runtime tier has its own Redis in this Compose project; see
[AIHUB Redis](#aihub-redis). Neither publishes a port.

### AIHUB PostgreSQL cutover (ADR-0246)

The move from the shared `aihub-db` to `aihub-postgres` is an operator
procedure, not a deploy side effect: until it runs, the app services keep
their existing networks and `depends_on`, and only the Vault URLs change.
It runs in one maintenance window of about 15 minutes, at a low-traffic
hour chosen from `usage_records` and announced beforehand (Q11). Rollback
inside the window is restoring the previous Vault secret versions and
restarting the apps; `aihub-db` is left untouched either way.

0. **Before deploying the code that reads the migration bundle.** Write
   `secret/aihub/production/database-migration` (field `url`) and
   `secret/aihub/sandbox/database-migration` (field `sandbox_url`) holding
   the **current** migration URL on `aihub-db`, and create both host
   directories (`AIHUB_MIGRATION_SECRETS_HOST_DIR`,
   `AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR`), because the Vault Agent
   healthcheck and `migrate` require the bundle. Also create the superuser
   password file (owner `70:0`, mode `0440`; see step 1), since Compose
   requires `AIHUB_POSTGRES_SUPERUSER_PASSWORD_FILE`.
1. **Stand up the new instance.** Create the superuser password file owned
   `70:0` with mode `0440` — root has no `DAC_OVERRIDE`, so the entrypoint
   reads it through the root group's read bit — then start
   `aihub-postgres`, and run `ops/postgres/provision-roles.sql` as the
   `postgres` superuser with every role password passed as a `psql`
   variable — every login on the new instance gets a new password (Q12).
   This creates both databases, the owner/runtime roles, the
   narrow logins (`aihub_sandbox_reader`, `aihub_email_budget`,
   `aihub_email_wal_production`, `aihub_email_wal_sandbox`,
   `aihub_monitoring`) and the default privileges.
2. **Stop the writers.** Drain and stop every app slot of both tiers and
   suspend the scheduled jobs that write, so no new rows land in the old
   databases during the dump.
3. **Dump and restore.** First take one separate dump of the four tables
   this repository did not create — `academic_samples`, `wispace_samples`,
   `wispace_essay_references`, `quota_backup_20261003` — encrypted with
   `age` to the backup key, and keep it; those tables do not move (Q3).
   Then `pg_dump -Fc` both databases from `aihub-db` excluding them, and
   restore through a filtered table of contents. The old `aihub` holds the
   `pg_stat_statements` extension (in `public`) and the `aihub_monitoring`
   schema with its `SECURITY DEFINER` functions: restoring as the tier
   owner fails on `CREATE EXTENSION` (superuser only), and a restored
   `aihub_monitoring` would be owner-owned and collide with the step 4
   install. So per database: `pg_restore -l dump > toc`, delete the
   `EXTENSION pg_stat_statements` and `COMMENT ... EXTENSION
pg_stat_statements` lines and every `aihub_monitoring`
   schema/function/ACL entry from `toc`, then restore as the tier owner,
   not as the superuser — `pg_restore --no-owner --no-acl
--role=aihub_production_owner -L toc` for `aihub` and
   `--role=aihub_sandbox_owner` for `aihub_sandbox` — so every restored
   object is owner-owned.
4. **Install monitoring, then re-run provisioning.** As the `postgres`
   superuser, install `ops/monitoring/postgres-snapshot.sql` in `aihub`
   only — it grants `CONNECT ON DATABASE aihub` — and
   `ops/monitoring/postgres-statements.sql` in each database (`aihub`
   and `aihub_sandbox`). They create the `pg_stat_statements` extension
   and the `aihub_monitoring` schema, owned by the superuser (the schema
   outside `public`), because the functions read cluster-wide
   statistics. The snapshot installer tolerates the `aihub_monitoring`
   role and schema step 1 already created, so steps 1 then 4 run without
   error. Then re-run the provisioning script so ownership and grants
   cover the restored objects; it fails closed if any object in `public`
   is not owned by the tier owner (Q10), extension objects excluded.
5. **Recreate logical decoding.** On the new instance, recreate the empty
   `aihub_email_delivery` publication and a fresh `pgoutput` slot per
   database (see [email-outbox](email-outbox.md#postgresql-and-vault-setup));
   slots do not transfer with a dump. The `wal_level=logical` settings come
   from the Compose `command`, not `ALTER SYSTEM`.
6. **Switch Vault and restart.** Provision the runtime bundles with the
   runtime-role URLs and the `database-migration` bundles with the owner
   URLs (each tier's policy reads only its own `database-migration` path),
   restart both Vault Agents, then start `migrate`/`migrate-sandbox` and the
   app slots. Point the backup job at the new container with
   `AIHUB_POSTGRES_CONTAINER=aihub-production-aihub-postgres-1` in
   `~/.aihub-backup.env` (not the CD-managed crontab, which CD rewrites).
7. **Verify, then wait.** Health, tier proof, email WAL slot active, queue
   draining, row counts against the pre-stop snapshot. Rollback inside the
   window is restoring the previous Vault secret versions and restarting
   the apps. Keep `aihub-db` untouched for 7 days as the rollback point; do
   not decommission it, drop its roles, or rotate its shared credentials
   inside that window. After 7 stable days, take one final encrypted
   backup, then drop `aihub`, `aihub_sandbox` and the AIHUB-specific roles
   on `aihub-db` (Q12). Rotating `aihub_admin` belongs to the cluster owner
   as a follow-up issue, because other applications use it.

### Organization Identity Configuration row-level security (#786)

Deploy this in two releases so the previous image remains compatible with the
schema during each cutover (ADR-0270).

`bun run migrate` applies every pending migration in its source revision.
Release N must therefore use a migration source containing `0107` but not
`0108`; Release N+1 is the first source revision that contains `0108`.

1. **Release N:** include migration `0107_organization_identity_readiness_function`
   and the application change that reads roster readiness through its narrow
   function. Confirm `organization_identity_configs` still has RLS disabled.
   Deploy Release N to both Production and Sandbox and verify `identity:set`,
   `identity:release`, the membership roster, and grading with an active
   identity configuration.
2. **Release N+1:** only after Release N is running in both tiers, apply
   migration `0108_organization_identity_configs_rls` through the
   `database-migration` bundle for each database. It enables RLS without
   `FORCE ROW LEVEL SECURITY`. Confirm the installed state as the database
   owner:

   ```sql
   SELECT relrowsecurity, relforcerowsecurity
   FROM pg_class
   WHERE oid = 'public.organization_identity_configs'::regclass;

   SELECT policyname, cmd, roles, qual, with_check
   FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename = 'organization_identity_configs';
   ```

   Expect `relrowsecurity = true`, `relforcerowsecurity = false`, and one
   `FOR ALL` policy whose `USING` and `WITH CHECK` call
   `aihub_current_organization()`.

3. **Production check:** send one real grading request for an Organization
   with an active identity configuration and confirm a Signed User Assertion
   is still required. Watch for `identity outage` errors for 24 hours before
   closing #786. Run the same signed-assertion smoke in Sandbox.
4. **Rollback:** in each affected database, run the following as the owner
   through its `database-migration` bundle, then add and apply a new forward
   migration recording the rollback. The policy and functions remain in place
   and can be re-enabled with one statement.

   ```sql
   ALTER TABLE public.organization_identity_configs DISABLE ROW LEVEL SECURITY;
   ```

### PostgreSQL password rotation

PostgreSQL accepts one password per role, so there is no dual-password
window like Redis. Overlap the _values_ instead — keep the previous Vault
version until the restart is verified:

1. Put the new password in the Vault bundle (runtime or migration) and note
   the previous KV version. Running processes keep the old password in
   memory until they restart.
2. `ALTER ROLE <role> PASSWORD '<new>'` as the `postgres` superuser. From
   this moment only the new password connects, so restart the tier's Vault
   Agent and app slots immediately and run `migrate` if the owner password
   rotated.
3. Verify health and a fresh login, then destroy the old KV version.
   Rollback inside the window is the reverse: restore the previous version,
   `ALTER ROLE` back, restart.
4. The `postgres` superuser password is not in Vault: change it with
   `ALTER ROLE postgres PASSWORD ...` through `docker exec`, then rewrite
   the host password file. Editing the file alone does nothing — the image
   reads `POSTGRES_PASSWORD_FILE` only when it initializes an empty data
   directory.

### Postgres backups

`scripts/ops/backups/backup-postgres.sh` runs from the CD-managed crontab at minute 47
of every hour (#281, spec 10 §N.4). It runs `pg_dump -Fc` for each database
in turn. Set the containers in `~/.aihub-backup.env` because CD rewrites the
crontab:

- `aihub` and `aihub_sandbox`: `AIHUB_POSTGRES_CONTAINER` (default `aihub-db`
  until the cutover sets it to `aihub-production-aihub-postgres-1`).
- `ielts_speaking_db`: `AIHUB_SPEAKING_POSTGRES_CONTAINER` (default `aihub-db`,
  the shared cluster that Speaking still uses).

The job encrypts each dump on the host with `age` to one or more configured public
keys, and copies it to the Cloudflare R2 bucket with a pinned `rclone`
image. It writes one line per database to `~/aihub-postgres-backup.log` and
exits non-zero when any database fails. It takes its own lock, not the
host-wide job lock, so a long sweep cannot make it skip an hour. It reports to
Prometheus as task `postgres-backup`: a failed run alerts at once, and two
hours and 20 minutes without a success alert as missed
([Scheduled jobs](aihub-observability.md#scheduled-jobs)).

Since #2451 ([ADR-0276](../adr/0276-a-postgres-backup-carries-a-manifest-from-its-own-snapshot.md))
each dump is published with an encrypted Backup manifest taken from the same
PostgreSQL snapshot: one read-only repeatable-read session exports the
snapshot, counts every application table and reads the migration state, and
`pg_dump --snapshot` imports that same snapshot. AIHUB's `schema_migrations`
state includes the applied time. Speaking's `alembic_version` state includes
the revision and the time the backup observed it, since Alembic stores no
applied time.
The manifest (version 1 JSON) records the dump object name, Restore point,
source database and host, encrypted dump size and SHA-256, recipient
fingerprints, schema-qualified table row counts, and the newest migration
state. It is encrypted with the same `AGE_RECIPIENT`
as the dump. Each retention prefix receives the dump first and the manifest
last, so a `.manifest.age` without its `.dump.age` is incomplete; restore
selectors glob `*.dump.age` only, never the sidecar.

The encrypted size of the last complete hourly pair is kept per database in
`~/.aihub-backup-state/shrink/<db>`. A dump strictly below half that size fails
before publication; exactly half is admissible. The first run bootstraps the
baseline from the newest complete hourly pair in the bucket, or logs
`shrink_baseline bootstrap reason=no_prior_evidence` when no reliable evidence
exists, and a corrupt baseline fails the run. For a deliberate purge, add
`AIHUB_BACKUP_SHRINK_OVERRIDE=<db>:<reason>` to `~/.aihub-backup.env` (mode
0600): the next run that would fail consumes the line atomically after the
lock and fence checks and logs the reason. A skipped or restore-fenced run
does not consume it, and it is never logged with secret values.

Hourly, daily and monthly outcomes are tracked separately (windows 8400 s,
26 h and 32 days) in `~/.aihub-backup-state/cadence/`, with one record per
unresolved missing period under `~/.aihub-backup-state/missing/`. A later
success never rewrites a missing period. Repair one from its original
retained hourly pair (never from a later dump), or accept it explicitly:

```sh
./scripts/ops/backups/backup-postgres.sh repair aihub daily 2026-12-02
./scripts/ops/backups/backup-postgres.sh acknowledge aihub daily 2026-12-02 \
  --reason 'accepted gap: <why>'
```

Repair records the actual operation time while keeping the pair's covered
Restore point, so a late repair never makes an old snapshot look fresh.
Acknowledgement clears only that gap and never creates success evidence. The
alerts are `AIHUBPostgresBackupCadenceMissed` (freshness from the oldest covered
Restore point across all three databases, or from activation for a database that never
succeeded) and `AIHUBPostgresBackupMissingPeriod`. After a deployment installs
or restores the schedule, one catch-up backup runs only when hourly evidence is
stale; it rechecks freshness under the backup lock and refuses while the
restore fence holds. A failed catch-up is reported but does not undo the
installed schedule. The Restore fence's post-lift backup stays the only
mandatory one: lift restores the schedule with `AIHUB_BACKUP_POST_RESTORE=1`,
so that restore skips the backup catch-up.

After `install` or `restore` ends a suspension, the installer reads the verified
managed crontab for daily `host-scheduled-job.sh` entries. It compares each
fixed UTC start with the original suspension timestamp (inclusive) and the
schedule's return (exclusive). A background worker runs each due job once, in
order of its latest missed start. Hourly and more frequent jobs wait for cron.
The deployment does not wait for the worker.

The wrapper takes its usual per-job and host locks. The worker retries a busy
lock every five seconds for up to 90 minutes per job, and stops if another
suspension or restore fence appears. A command failure is logged once and the
worker moves on. Neither failure nor lock exhaustion rolls back the schedule
or changes the release result. Check `~/aihub-ops-job.log` for `catch-up`,
`scheduled_at` (UTC) and the exit status (`75` means lock contention persisted).
The usual job logs and metrics record each run that reached the CLI.

`ship-security-journal.sh` runs every minute from the managed crontab for
`aihub` and `aihub_sandbox` only. It
uploads bounded batches to `journal/<database>/<UTC stamp>-<random>.jsonl.age`
and marks only uploaded rows shipped after the upload succeeds. Shipped rows
older than 30 days are pruned from Postgres. The job uses the backup job's
config, pinned `age` and `rclone`, bucket, recipient and database container.
Failures are logged to `~/aihub-security-journal.log` as `step=... error=...`
or `reason=...`.
Prometheus reports task `security-journal` with a five-minute missed-job
window and alerts when the oldest unshipped row exceeds five minutes.

The restore fence flushes the journal once after every app writer stops. A
failed flush does not remove the fence: `restore-fence.sh status` shows
`security_journal_flush=failed`, warns that acts from about the last minute may
be missing, and `~/aihub-restore.log` records the failure.

| Bucket prefix   | Written by                           | Kept at least (R2 lock) |
| --------------- | ------------------------------------ | ----------------------- |
| `hourly/<db>/`  | every run                            | 2 days (48 pairs)       |
| `daily/<db>/`   | the 00 UTC run                       | 30 days                 |
| `monthly/<db>/` | the 00 UTC run on day 01             | 365 days                |
| `journal/<db>/` | every minute when rows are unshipped | 400 days                |

These periods are a **minimum**. Each prefix has an R2 bucket lock rule for its
period, so no object credential can overwrite or delete an object before then,
and a lifecycle rule of the same length that deletes it afterwards. Deletion is
asynchronous: R2 usually removes an object within 24 hours after the period
ends. The expected rules, including the 7-day multipart abort rule, are in
`ops/backups/r2-bucket-rules.json`. The lock protects against the host's
credential, not against an account administrator, who can remove a rule. The
**backup RPO is about one hour**; Security journal shipping runs every minute.

**Speaking erasure and recovery.** A monthly dump taken before an erasure can
still contain the learner's rows for 365 days plus the lifecycle deletion
delay. There is no guaranteed deletion deadline. Keep any restored Speaking
database isolated until the Speaking team has reapplied and verified erasures
since the Restore point. The AIHUB Security journal does not replay Speaking
deletions. Before reopening traffic, verify that the team can recover the
original `PRIVACY_ERASURE_HMAC_KEY` separately from the dump. Record the first
published pair, off-host Restore point and key recovery evidence in
[AiSpeaking #9](https://github.com/AiHub-Ecosystem/AiSpeaking/issues/9).

A backup whose object name already exists in a locked prefix fails visibly; it
never replaces the object.

**Verified on 2026-12-28 (#2450).** The backup job's credential, used from the
Production host through the pinned `rclone`, created a small object under
`hourly/lock-probe/`. Overwriting it and deleting it were both refused with
`409 ObjectLockedByBucketPolicy`, and its content was unchanged. The hourly and
daily backups of `aihub` and `aihub_sandbox` kept succeeding after the rules were enabled.
To repeat the check, use a new object under `hourly/lock-probe/`, never a real
backup; the lifecycle rule removes it.

Host setup, once:

- The bucket owner creates a lock rule that prevents overwrites under
  `journal/`, and a lifecycle rule that expires `journal/` objects after 400
  days. The shipper never deletes objects or reuses an object name.

- `~/.aihub-backup.env`, mode `0600`, holds `R2_ACCOUNT_ID`,
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (an R2 token limited to Object
  Read & Write on the bucket), `R2_BUCKET`, and `AGE_RECIPIENT` (one or more
  space-separated `age1...` public keys, quoted when listing more than one,
  such as `AGE_RECIPIENT="age1custodian... age1rehearsal..."`). The script
  refuses to run with any other file mode, or when `AGE_RECIPIENT` is empty,
  contains an entry that is not `age1...`, or repeats a recipient.
  - **Adding a recipient:** append the new `age1...` public key separated by a
    space in `~/.aihub-backup.env`, keeping mode `0600` and avoiding
    world-readable temp files. Only subsequent dumps, manifests, and Security
    journal batches are encrypted to the added key; already-uploaded objects
    keep the recipients they were written with.
  - **Removing a recipient:** delete that `age1...` entry from `AGE_RECIPIENT`
    in `~/.aihub-backup.env` (mode `0600`). Subsequent dumps, manifests, and
    journal batches stop encrypting to it immediately; objects written earlier
    remain readable by the removed key until R2 lifecycle expires them (up to
    365 days for `monthly/`, 400 days for `journal/`).
- The script downloads the `age` release on its first run into
  `~/.aihub-backup-tools/` and refuses it unless the tarball's SHA-256 matches
  the one pinned in the script.

The **age private key never goes on the Production host** — neither for a
restore rehearsal nor for a real restore. Custodian keys live in the operators'
password managers; losing every key makes every backup useless, the same
failure that cost the shared Vault on 2026-10-18.

#### Restore rehearsal and restore

The rehearsal runs **off-host** with
`scripts/ops/backups/restore-postgres-rehearsal.sh <aihub|aihub_sandbox|ielts_speaking_db> <hourly|daily|monthly|random-daily>`
(the old SSH rehearsal command on the Production host is removed;
[ADR-0286](../adr/0286-backups-write-once-multi-recipient-off-host-rehearsal.md)).
The `age` identity arrives on stdin, travels through a pipe, and is never
written to disk or placed in arguments, container environment variables, or
logs. The rehearsal reads only R2 settings from a mode-`0600` config file and
requires neither `AGE_RECIPIENT` nor a database container on the caller.

It checks:

- **Pair selection and freshness:** only complete `.dump.age`/`.manifest.age`
  pairs are eligible (`hourly`, `daily`, `monthly` take the newest complete
  pair; `random-daily` takes a random complete pair from `daily/`). No eligible
  complete pair fails with `reason=no_dump` (with `detail=manifest_missing`
  when dumps exist without a matching manifest). Freshness against the pair's
  Restore point is bounded to `8400` s (hourly), `93600` s (daily), and
  `2764800` s (monthly); exceeding the bound fails with `reason=stale_dump`.
  For `random-daily`, the pair must lie in the past and within the 30-day
  retention plus one day (`2678400` s).
- **Manifest and ciphertext integrity (before restoring):** decrypts the
  manifest, requires `schema_version` `1`, checks `database`, `dump_object`,
  and `restore_point` against the selected object, and verifies the encrypted
  dump's byte size and SHA-256 digest.
- **Isolated restore and completeness:** restores into a disposable Postgres
  container with `--network none` and resource limits using the exact
  digest-pinned image from `docker-compose.production.yml` (no environment
  override). It then runs `scripts/ops/backups/backup-snapshot.sql` and
  requires exact equality with the manifest on the schema-qualified table
  inventory, every table's row count, and the newest migration state: the
  `schema_migrations` filename and applied time for AIHUB, or the Alembic
  revision for Speaking. Each snapshot records its own `observed_at`, so those
  timestamps can differ. The rehearsal never queries the live database.
- **Bounds and cleanup:** every R2 operation, decryption, restore, and count
  query is bounded by timeout, and `EXIT`/`INT`/`TERM` traps remove the
  disposable container, its anonymous Postgres data volume, and the scratch
  directory even when signalled during a child command.

The log line appends `tier`, `result=ok|mismatch` (or `failed reason=...`),
`object`, `restore_point`, `loss_window_seconds`, table/mismatch counts
(naming at most five tables per category on mismatch, never row data), and
elapsed `seconds`. Exit `0` occurs only for `result=ok`.

##### Scheduled workflow, drift check, and alerting (#2454, #2450)

`.github/workflows/restore-rehearsal.yml` runs on GitHub-hosted runners off
`main` using the dedicated `restore-rehearsal` Environment (no approval gate,
because a schedule cannot wait for ADR-0267 approval):

- **Weekly rehearsal:** Mondays at `03:37` UTC (`37 3 * * 1`), running
  `restore-postgres-rehearsal.sh` for `aihub`, `aihub_sandbox`, and
  `ielts_speaking_db` in sequence. All three run even if one fails; any failure
  fails the job. `scripts/ops/backups/rehearsal-tier.mjs`
  rotates whole UTC weeks since Monday `2026-12-28` modulo `4` — `hourly`,
  `daily`, `monthly`, `random-daily` — so the sequence never jumps at a year
  boundary. A single `report` job runs on a separate runner with `if: always()`
  whenever `rehearse` or `bucket-rules` is not skipped, prepares SSH once, and
  attempts every non-skipped task even if an earlier report fails; failures,
  timeouts, and cancellations report `failure` over forced-command SSH, and the
  job fails if any report fails.
- **Daily bucket-rule drift check:** daily at `04:43` UTC (`43 4 * * *`),
  running `scripts/ops/backups/check-r2-bucket-rules.mjs` against
  `ops/backups/r2-bucket-rules.json`. `report` records
  `backup-bucket-rules success|failure` over forced-command SSH.
- **Recorder and alert windows:** CD installs
  `scripts/ops/backups/record-restore-rehearsal.sh` on the host and removes
  the retired `restore-postgres-rehearsal.sh` after sync succeeds. The
  recorder accepts only `restore-rehearsal success|failure`,
  `backup-bucket-rules success|failure`, and `true` (the tunnel-proof no-op
  from `scripts/ci/deploy/route-ssh-through-tunnel.sh`), rejecting everything
  else with exit `2`. It writes textfile metrics for `AIHUBScheduledJobFailed`,
  `AIHUBScheduledJobStale` (critical after 24 hours of continuing failure), and
  `AIHUBScheduledJobMissed` with `max_age` **8 days** (`691200` s) for
  `restore-rehearsal` and **2 days** (`172800` s) for `backup-bucket-rules`
  (GitHub can start scheduled workflows hours late). One line per result is
  appended to `~/aihub-restore-rehearsal-record.log`. Until the
  `restore-rehearsal` Environment exists, scheduled runs fail with a
  missing-secret error and send no alert.

**Running by hand:** trigger `Restore rehearsal and backup bucket rules` via
`workflow_dispatch` on `main` (or
`gh workflow run restore-rehearsal.yml --ref main -f job=rehearsal -f tier=hourly`).
Choose `job` (`all`, `rehearsal`, or `bucket-rules`) and, for rehearsals,
`tier` (`rotation`, `hourly`, `daily`, `monthly`, or `random-daily`).

**When a run fails:** open the failed workflow run to read the per-database
`rehearsal ... reason=...` or `bucket-rules failed reason=...` output (never
logged with secrets or row data). Fix the underlying cause (stale/missing dump,
manifest/digest mismatch, incomplete restore, Cloudflare API error/timeout, or
rule drift), then re-run `workflow_dispatch` so a fresh `success` clears
`AIHUBScheduledJobFailed` / `AIHUBScheduledJobStale` and resets the 8-day (or
2-day) missed window. If
reporting itself fails, check the forced-command SSH key, `authorized_keys`,
host reachability/tunnel, and `~/aihub-restore-rehearsal-record.log`.

**Human setup (roles only, no values):**

1. **GitHub Environment `restore-rehearsal`:** create with no required
   reviewers and restrict deployment branches to `main`.
2. **Rehearsal `age` key:** generate a dedicated keypair (separate from
   custodian keys), store the private key as `RESTORE_REHEARSAL_AGE_IDENTITY`,
   and keep its public `age1...` key ready for `AGE_RECIPIENT`.
3. **Read-only R2 token:** create an R2 token scoped to **Object Read only**
   on this backup bucket; store `R2_ACCOUNT_ID`, `R2_BUCKET`,
   `R2_REHEARSAL_ACCESS_KEY_ID`, and `R2_REHEARSAL_SECRET_ACCESS_KEY`.
4. **Read-only Cloudflare API token:** create a token with the account-level
   `Workers R2 Storage Read` permission and store it as
   `CLOUDFLARE_R2_READ_TOKEN`. Cloudflare's REST API does not offer a
   configuration-only permission (bucket-scoped object permissions apply only
   to the S3 API), so this token can list buckets, view bucket configuration,
   and read and list objects in every bucket of the account. Backups stay
   encrypted with `age`, the token cannot write or delete, and only the
   `bucket-rules` job receives it.
5. **Forced-command SSH key:** generate a dedicated SSH keypair, store the
   private key as `VPS_SSH_PRIVATE_KEY`, and add its public key on the host
   with:

   ```text
   command="<app-dir>/scripts/ops/backups/record-restore-rehearsal.sh",restrict ssh-ed25519 <public-key>
   ```

   If installed on a user other than the backup user, prefix
   `AIHUB_HOST_JOB_METRICS_DIR=<node-exporter-textfile-dir>` inside
   `command=`.

6. **Host and tunnel values:** store `VPS_HOST`, `VPS_USER`, `VPS_SSH_PORT`
   (optional, defaults to `22`), `VPS_SSH_KNOWN_HOSTS`, and (when using the
   Cloudflare Tunnel) `VPS_TUNNEL_HOSTNAME`, `VPS_TUNNEL_CLIENT_ID`, and
   `VPS_TUNNEL_CLIENT_SECRET`.

**Setup order:** (1) deploy `main` so `record-restore-rehearsal.sh` is
installed and `restore-postgres-rehearsal.sh` is removed from the host,
(2) confirm that the bucket has the lock rules in
`ops/backups/r2-bucket-rules.json`, or `backup-bucket-rules` fails immediately
and escalates to critical `AIHUBScheduledJobStale` after 24 hours, (3) create
the `restore-rehearsal` Environment, secrets, and `authorized_keys` entry,
(4) append the rehearsal public key to `AGE_RECIPIENT` in
`~/.aihub-backup.env`, (5) wait for a backup pair written with that recipient,
and (6) run the first rehearsal and bucket-rule check by hand with
`workflow_dispatch`.

**Known setup limits:**

- A task that has never reported has no metric series and cannot alert as
  missed, so the first manual run is part of setup.
- Only dump/manifest pairs written after the rehearsal recipient was added can
  be decrypted by it, so the `monthly` rotation week fails until a monthly
  pair encrypted to that recipient exists (and escalates to critical
  `AIHUBScheduledJobStale` after 24 hours). Open an issue naming the cause and
  owner and silence `AIHUBScheduledJobFailed` / `AIHUBScheduledJobStale` for
  `restore-rehearsal` with a link to it until the next 00 UTC day-01 monthly
  pair is written (a manual `tier=daily` or `tier=hourly` run only proves that
  tier, not monthly).
- `random-daily` picks any daily pair of the last 30 days, so for 30 days after
  the recipient was added it can pick one that the rehearsal key cannot decrypt.
  The recipient was added on 2026-12-28 after that day's daily run, so the first
  readable daily pair is 2026-12-29. If the run in the week of 2027-01-18 fails
  to decrypt an older pair, start it again by hand with `tier=random-daily`.

##### Real restore: fence, replace, validate, lift (#2436)

A real restore never runs against a live writer. One command fences every
writer of both tiers, the restored database is built beside the live one and
swapped in by rename, and traffic reopens only through `lift`, which refuses
until every checklist step is recorded or waived with a reason, 960 s have
passed since the last writer stopped, and the replication slots are correct
([ADR-0263](../adr/0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md)
decision 6). There is no maintenance mode; nginx answers 502 while the fence
holds. Recovery commands run as one-off containers, never through
`docker compose exec` into a stopped app container:

```sh
cd ~/aihub-be
sudo -n docker compose --env-file .env.production --profile blue-green --profile sandbox \
  -f docker-compose.production.yml run --rm --no-deps -T app \
  scripts/cli/cli.mjs <command> <args>
```

The image ENTRYPOINT is already `runtime-entrypoint.mjs`, so the command
names only the CLI target and its arguments.

Use `app-sandbox` instead of `app` for the Sandbox tier. Only the HTTP
bootstrap starts the email poller and schedulers, and the CLI dispatcher
never loads it, so a one-off container cannot run those background writers.
The database container below is `AIHUB_POSTGRES_CONTAINER` from
`~/.aihub-backup.env` (default `aihub-db`).

The ordinary `app` and `app-sandbox` one-offs do not mount the restore-fence
marker. Run `billing:statement --close`, `billing:adjust` and `usage:prune`
through `restore-fence.sh evidence-run` with `ops-evidence` or
`ops-evidence-sandbox` for the matching tier, passing
`--baseline /evidence/restore-baseline.json`. Run `email:restore-recover` the
same way; it reads the held fence marker instead of a baseline. Do not run
these guarded commands through the ordinary app one-offs during a restore.

1. **Fence.** Stop every writer before touching the database:

   ```sh
   ./scripts/ops/backups/restore-fence.sh fence
   ./scripts/ops/backups/restore-fence.sh status
   ```

   `fence` writes the marker `.aihub-restore-fence` in the deployment
   directory, suspends the managed host schedule (draining running jobs),
   stops every running app slot of both tiers with `docker compose stop`,
   and records the running services and the writers-stopped time.
   Postgres, Redis, the Vault agents, PgBouncer and nginx keep running;
   the app services use `restart: unless-stopped`, so a stopped slot stays
   down across a host reboot. While the marker exists, the backup job, the
   host-scheduled wrapper, the container watchdog, the
   scheduled Security journal shipper, the host-job installer
   (`install`/`restore`) and `blue-green-host.sh` refuse to run, so neither
   a hand-started backup nor a CD release can write or restart apps
   mid-restore. `status` shows the fence state, recorded steps, waivers
   and elapsed time, so a second operator can resume a long restore. The
   fence covers both tiers even when only one tier's database is restored;
   the replacement below runs per selected database.

2. **Baseline capture.** Before the restore, capture the usage, quota,
   Sandbox, idempotency and billing evidence the restore will lose
   ([ADR-0265](../adr/0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md)),
   after recording the Restore point on the fence: the capture requires a
   held fence with `restore_point`, and binds its window to it.
   `baseline-capture` is recordable once the operator declares its command
   available:

   ```sh
   export AIHUB_RESTORE_COMMANDS_AVAILABLE=baseline-capture
   ./scripts/ops/backups/restore-fence.sh record baseline-capture \
     --restore-point <Restore point ISO>
   ```

   Then capture with a one-off container that has the evidence directory
   mounted. The plain `app` one-off is read-only with no evidence mount, so
   use the `ops-evidence` service and point `AIHUB_EVIDENCE_HOST_DIR` at a
   persistent host directory (it is mounted writable at `/evidence` and holds
   no secrets):

   ```sh
   export AIHUB_EVIDENCE_HOST_DIR=/srv/aihub/restore-evidence
   # The deployment directory holding the held fence marker, mounted
   # read-only; the one-off sets APP_DIR and AIHUB_RESTORE_FENCE_MARKER to it.
   export AIHUB_DEPLOY_DIR=$PWD
   # Compose creates a missing bind source as root, but the one-off runs as
   # 10001, so the directory must exist and belong to it first.
   sudo install -d -o 10001 -g 10001 -m 0700 "$AIHUB_EVIDENCE_HOST_DIR"
   ./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
     scripts/cli/cli.mjs restore:evidence --capture true --actor <you> \
     --target production \
     --restore-point <Restore point ISO> \
     --out /evidence/restore-baseline.json
   ```

   The capture reads the live database and Redis while they are still
   readable; when they are not, restore the latest dump into a scratch
   database and capture with `--source dump --dump <object name>
--scratch-database <scratch db>`.
   See [`restore-evidence.md`](restore-evidence.md) for the baseline contents
   and the full gate checklist.

3. **Build the restored database beside the live one.** Check free disk
   first — the cluster temporarily holds a second copy of the database:

   ```sh
   df -h .
   sudo -n docker exec "$AIHUB_POSTGRES_CONTAINER" psql -U postgres -d postgres -Atc \
     "SELECT datname, pg_database_size(datname) FROM pg_database WHERE datname IN ('aihub', 'aihub_sandbox');"
   ```

   Download and decrypt the chosen dump on the **operator's own workstation**,
   never on the Production host. The `age` private key never reaches the host,
   and no plaintext dump file is written to it. Set `DUMP_OBJECT` to the
   selected `<db>-YYYYMMDDTHHMMSSZ.dump.age` name; its timestamp is the Restore
   point, taken before `pg_dump` started. On the workstation, using a temporary
   mode-`0700` directory, download with the pinned `rclone` image and decrypt
   with `age`:

   ```sh
   work_dir="$(mktemp -d)" && chmod 700 "$work_dir"
   trap 'rm -rf -- "$work_dir"' EXIT
   # Populate "$work_dir/rclone.env" on the workstation with read-only R2 credentials.
   docker run --rm --env-file "$work_dir/rclone.env" -v "$work_dir:/data" \
     rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5 \
     copyto "r2:$R2_BUCKET/hourly/aihub/$DUMP_OBJECT" "/data/backup.dump.age"
   age -d -i <workstation-key-file> -o "$work_dir/backup.dump" "$work_dir/backup.dump.age"
   ```

   Create the restore database on the host owned by the tier owner, then stream
   the restore over SSH into the database container with no plaintext dump file
   on the host:

   ```sh
   ssh <user>@<host> \
     'sudo -n docker exec aihub-production-aihub-postgres-1 psql -U postgres -d postgres -c "CREATE DATABASE aihub_restore OWNER aihub_production_owner;"'
   ```

   When no `pg_stat_statements`/`aihub_monitoring` entries need filtering,
   stream the custom-format dump directly over SSH into `pg_restore` reading
   stdin (use `--exit-on-error` so restore stops on the first failure; a
   non-zero exit means dropping `aihub_restore` and starting again):

   ```sh
   ssh -T <user>@<host> \
     'sudo -n docker exec -i aihub-production-aihub-postgres-1 pg_restore --exit-on-error --no-owner --no-acl --role=aihub_production_owner -d aihub_restore' \
     <"$work_dir/backup.dump"
   ```

   When filtering the table of contents with the cutover recipe from step 3 of
   the cluster cutover above (drop the `pg_stat_statements` extension entries
   and every `aihub_monitoring` entry), run `pg_restore -l` and
   `pg_restore -L ... -f -` on the **workstation** (`-L` requires a seekable
   file, so filtering happens locally) and stream the resulting SQL over SSH
   into `psql` inside the database container. Run the block with
   `set -euo pipefail` and `--single-transaction` so a truncated `pg_restore`
   stream cannot leave `psql` exiting `0` with a partial database; a non-zero
   exit on either side of the pipe means dropping `aihub_restore` and starting
   again:

   ```sh
   (
     set -euo pipefail
     pg_restore -l "$work_dir/backup.dump" >"$work_dir/toc.txt"
     grep -v 'EXTENSION pg_stat_statements' "$work_dir/toc.txt" \
       | grep -v 'aihub_monitoring' >"$work_dir/toc.filtered"
     {
       printf 'SET ROLE aihub_production_owner;\n'
       pg_restore --no-owner --no-acl -L "$work_dir/toc.filtered" -f - "$work_dir/backup.dump"
     } | ssh -T <user>@<host> \
       'sudo -n docker exec -i aihub-production-aihub-postgres-1 psql -U postgres -d aihub_restore -v ON_ERROR_STOP=1 --single-transaction'
   )
   ```

   Replace `aihub-production-aihub-postgres-1` with the host's
   `AIHUB_POSTGRES_CONTAINER` if it differs. For Sandbox use `aihub_sandbox`,
   `aihub_sandbox_restore` and `aihub_sandbox_owner`. A clean exit is part of
   validation; the live database stays untouched until the swap, and removing
   `$work_dir` clears the decrypted dump from the workstation.

4. **Swap by rename.** On the still-live database, drop its replication
   slot so WAL cannot accumulate against an orphaned slot, then create the
   empty publication and a fresh `pgoutput` slot on the restored database
   (slots do not transfer with a dump; naming follows
   [email-outbox](email-outbox.md#postgresql-and-vault-setup)):

   ```sql
   -- on aihub (production), then aihub_sandbox with slot aihub_sandbox_email_delivery
   SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots
   WHERE slot_name = 'aihub_email_delivery';
   -- on aihub_restore:
   CREATE PUBLICATION aihub_email_delivery;
   SELECT pg_create_logical_replication_slot('aihub_email_delivery', 'pgoutput');
   ```

   Terminate connections to both databases, then rename — the swap is
   fast and reversible until the kept database is dropped:

   ```sql
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity
   WHERE datname IN ('aihub', 'aihub_restore') AND pid <> pg_backend_pid();
   ALTER DATABASE aihub RENAME TO aihub_pre_restore;
   ALTER DATABASE aihub_restore RENAME TO aihub;
   ```

   Afterwards reinstall the monitoring SQL as the `postgres` superuser
   (`ops/monitoring/postgres-snapshot.sql` in `aihub` only and
   `ops/monitoring/postgres-statements.sql` in each database, as in cutover
   step 4), re-run provisioning from cutover step 1 so ownership and
   grants cover the restored objects (it fails closed on ownership), and
   run the one-off migration for each swapped tier:

   ```sh
   sudo -n docker compose --env-file .env.production --profile blue-green --profile sandbox \
     -f docker-compose.production.yml run --rm --no-deps -T migrate
   sudo -n docker compose --env-file .env.production --profile blue-green --profile sandbox \
     -f docker-compose.production.yml run --rm --no-deps -T migrate-sandbox
   ```

   When the `database-pooler` profile is active, restart `pgbouncer`
   (`docker compose ... restart pgbouncer`) so pooled server connections
   cannot keep using the pre-restore database.

5. **Validate and record the swap.** Validation is the clean `pg_restore`
   exit from step 3, successful provisioning and a successful `migrate`.
   Record per-table row counts in the restore log as evidence (the same
   count query the rehearsal uses), compared with the kept pre-restore
   database only when it is readable; the comparison does not block:

   ```sh
   ./scripts/ops/backups/restore-fence.sh record restore-validate-swap \
     --restore-point <YYYYMMDDTHHMMSSZ from the dump object name>
   ```

6. **Reopen checklist, in order.** Run each command with the one-off
   container from the preamble, then record it. `baseline-capture` and
   `restore-evidence` can be recorded after declaring their commands with
   `AIHUB_RESTORE_COMMANDS_AVAILABLE`; `restore-reapply` ships and needs no
   declaration. A step
   can be waived with a reason, which stays visible in the restore
   log and is repeated by `lift`:

   - `email-restore-recover` — runs `email:restore-recover` through
     `restore-fence.sh evidence-run` for every tier that was restored
     (`ops-evidence` with `--target production`, `ops-evidence-sandbox` with
     `--target sandbox`) before recording this step, so the restored outbox is
     resolved before dispatch resumes
     ([ADR-0264](../adr/0264-a-restored-email-outbox-is-resolved-before-dispatch-resumes.md),
     [email-outbox](email-outbox.md#after-a-database-restore)). Run it first
     without `--apply` (with `--actor`, `--target` and `--restore-point`),
     read the dry run, then add `--apply true` and run it again for each
     restored tier. It runs first
     because account erasure decrypts queued email, so a missing payload key
     has to surface before `closed-account-reerase`. If the Restore point has
     passed 20 hours when you are ready to lift, run it again.
   - `restore-reapply` — collect and replay the journal for each restored
     database before recording this step. Objects are immutable and named
     `<UTC upload stamp>-<random>.jsonl.age`; the upload stamp is not earlier
     than the acts in the object.

     Set the database, target, and service for the restored tier:

     | Database        | `target`     | `service`              |
     | --------------- | ------------ | ---------------------- |
     | `aihub`         | `production` | `ops-evidence`         |
     | `aihub_sandbox` | `sandbox`    | `ops-evidence-sandbox` |

     On the host, run this block. It refuses a download directory containing
     prior objects, stops on listing failures or unexpected names, and downloads
     directly into the host directory. The temporary R2 env file is removed on
     success or failure:

     ```sh
     (
     set -euo pipefail
     source "$HOME/.aihub-backup.env"
     RCLONE_IMAGE='rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5'
     database=aihub
     restore_point='<Restore point ISO>'
     download_dir="$HOME/restore-journal-$database"
     if [[ -d "$download_dir" ]] && [[ -n "$(find "$download_dir" -mindepth 1 -print -quit)" ]]; then
       printf 'refusing non-empty directory: %s\n' "$download_dir" >&2
       exit 1
     fi
     mkdir -m 700 -p "$download_dir"
     chmod 700 "$download_dir"
     temp_dir="$(mktemp -d "$HOME/.aihub-journal-list.XXXXXX")"
     rclone_env="$temp_dir/rclone.env"
     trap 'rm -f -- "$rclone_env"; rm -rf -- "$temp_dir"' EXIT
     {
       printf 'RCLONE_CONFIG_R2_TYPE=s3\nRCLONE_CONFIG_R2_PROVIDER=Cloudflare\n'
       printf 'RCLONE_CONFIG_R2_ACCESS_KEY_ID=%s\n' "$R2_ACCESS_KEY_ID"
       printf 'RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=%s\n' "$R2_SECRET_ACCESS_KEY"
       printf 'RCLONE_CONFIG_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\n' "$R2_ACCOUNT_ID"
       printf 'RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true\n'
     } >"$rclone_env"
     chmod 600 "$rclone_env"
     listing="$temp_dir/listing"
     selected="$temp_dir/selected"
     sudo -n docker run --rm --env-file "$rclone_env" "$RCLONE_IMAGE" lsf "r2:$R2_BUCKET/journal/$database" --files-only >"$listing"
     cutoff="$(date -u -d "$restore_point - 1 hour" +%Y%m%dT%H%M%SZ)"
     : >"$selected"
     while IFS= read -r name; do
       [[ -n "$name" ]] || continue
       if [[ "$name" =~ ^([0-9]{8}T[0-9]{6}Z)-([[:xdigit:]]{16})[.]jsonl[.]age$ ]]; then
         stamp="${BASH_REMATCH[1]}"
       else
         printf 'unexpected journal object name: %s\n' "$name" >&2
         exit 1
       fi
       if [[ "$stamp" > "$cutoff" || "$stamp" == "$cutoff" ]]; then
         printf '%s\n' "$name" >>"$selected"
       fi
     done <"$listing"
     listed_count="$(wc -l <"$listing")"
     selected_count="$(wc -l <"$selected")"
     while IFS= read -r name; do
       sudo -n docker run --rm --env-file "$rclone_env" -v "$download_dir:/data" "$RCLONE_IMAGE" copyto "r2:$R2_BUCKET/journal/$database/$name" "/data/$name"
     done <"$selected"
     downloaded_count="$(find "$download_dir" -maxdepth 1 -type f -name '*.jsonl.age' | wc -l)"
     printf 'listed=%s selected=%s downloaded=%s\n' "$listed_count" "$selected_count" "$downloaded_count"
     [[ "$selected_count" -eq "$downloaded_count" ]]
     rm -f -- "$rclone_env"
     rm -rf -- "$temp_dir"
     trap - EXIT
     )
     ```

     On the workstation, start a child `bash` shell first and run the next
     blocks in it. If it stops unexpectedly, remove `./restore-journal.*`
     before retrying. Keep that shell open so the variables and paths persist.
     Copy the `downloaded` count printed on the host into `expected_objects`.
     The encrypted copies remain on the host until the final cleanup block.
     Decrypt every object into one mode-600 plaintext file before replay; a
     failed copy or decrypt exits before any replay command runs:

     ```sh
     set -euo pipefail
     database=aihub
     target=production
     service=ops-evidence
     expected_objects=0 # replace with the host's downloaded count
     work_dir="$(mktemp -d ./restore-journal.XXXXXX)"
     chmod 700 "$work_dir"
     encrypted_dir="$work_dir/encrypted"
     mkdir -m 700 "$encrypted_dir"
     scp -r "<user>@<host>:restore-journal-$database/." "$encrypted_dir/"
     shopt -s nullglob
     objects=("$encrypted_dir"/*.jsonl.age)
     [[ "${#objects[@]}" -eq "$expected_objects" ]] || {
       printf 'expected %s encrypted objects, received %s\n' "$expected_objects" "${#objects[@]}" >&2
       exit 1
     }
     plaintext="$work_dir/payload.jsonl"
     : >"$plaintext"
     chmod 600 "$plaintext"
     decrypted_objects=0
     for object in "${objects[@]}"; do
       age -d -i "<private age key file>" "$object" >>"$plaintext"
       decrypted_objects=$((decrypted_objects + 1))
     done
     [[ "$decrypted_objects" -eq "$expected_objects" ]]
     allow_empty_args=()
     ```

     For a verified empty listing only, run
     `./scripts/ops/backups/restore-fence.sh status` on the host and confirm `security_journal_flush=success`; then set
     `allow_empty_args=(--allow-empty true)` in the still-open workstation shell.
     Preview and apply are separate blocks so the preview can be read. A run
     counts only when its output ends with the `security_journal_reapply`
     summary line. A non-zero exit with that summary can mean some entries
     remain unresolved while resolved entries were applied. Without that final
     summary line, find the error and assume nothing was completed. The first
     completed preview is the complete contacts and withdrawn list, including
     if the SSH connection drops during apply:

     ```sh
     remote_command="set -e; export AIHUB_DEPLOY_DIR=\$HOME/aihub-be AIHUB_EVIDENCE_HOST_DIR=/srv/aihub/restore-evidence; cd \$AIHUB_DEPLOY_DIR; ./scripts/ops/backups/restore-fence.sh evidence-run $service scripts/cli/cli.mjs restore:reapply --target $target --actor '<username>' --since '<Restore point ISO>' ${allow_empty_args[*]}"
     preview_output="$(mktemp "$work_dir/preview-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
     if ssh -T '<user>@<host>' "$remote_command" <"$plaintext" >"$preview_output"; then
       preview_status=0
     else
       preview_status=$?
     fi
     cat "$preview_output"
     if ! tail -n 1 "$preview_output" | grep -q '"event":"security_journal_reapply"'; then
       printf 'No replay summary: find the error and assume nothing completed.\n' >&2
       exit 1
     fi
     if [[ "$preview_status" -ne 0 ]]; then
       printf 'Preview reports unresolved entries; read it before applying resolved entries.\n' >&2
     fi
     ```

     Read the earliest and newest entries, every ownership transfer and
     identity-configuration change (including issuer, status, JWKS URL and key
     thumbprints), unresolved and withdrawn entries with their commands, and
     the contact lists before applying.

     | Unresolved reason          | Operator action                                                                                                                                                                                                                                           |
     | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
     | `sole_owner`               | The Organization ids are in `security_journal_contacts`. Waive with the entry ID; after lift, the active owner transfers ownership in the application, then run `user:close` and `user:erase` for the closed account. An admin cannot transfer ownership. |
     | `last_owner`               | Waive with the entry ID; after lift, make another member owner in the application, then repeat the removal or demotion.                                                                                                                                   |
     | `new_owner_unavailable`    | The account is absent or not active in the restored database. Waive with the entry ID; after lift, the current owner invites the person again and transfers ownership.                                                                                    |
     | `issuer_claimed_elsewhere` | Resolve the issuer claim with its owning Organization, rerun, or waive with the entry ID if unresolved before lift.                                                                                                                                       |
     | `subject_mismatch`         | Do not apply the mismatched entry. Waive with its entry ID and investigate the journal and restored subject association.                                                                                                                                  |
     | `invalid_configuration`    | Do not apply the invalid journaled configuration. Waive with its entry ID and review the issuer, URL, keys, algorithms and TTL.                                                                                                                           |
     | `actor_is_target`          | Rerun with a different active operator, or waive with the entry ID if none is available.                                                                                                                                                                  |
     | `actor_invalid`            | Rerun with a valid active operator, or waive with the entry ID if one is unavailable.                                                                                                                                                                     |
     | `erasure_unavailable`      | Repair the missing runtime storage or keyring configuration and rerun, or waive with the entry ID.                                                                                                                                                        |
     | `erasure_incomplete`       | Resolve the reported storage failure and rerun, or waive with the entry ID.                                                                                                                                                                               |
     | `marker_failed`            | Resolve the marker-write failure and rerun, or waive with the entry ID.                                                                                                                                                                                   |
     | `act_failed`               | Resolve the failed act and rerun, or waive with the entry ID.                                                                                                                                                                                             |
     | `not_closed`               | Confirm closure in the restored database; this entry does not close an account. Waive with the entry ID if it remains unresolved.                                                                                                                         |

     A membership entry with outcome `withdrawn` and reason
     `membership_absent_or_disabled` is listed separately, not as unresolved.
     After lift, an Organization owner or admin can restore access through the
     application invitation flow.

     Do not record `restore-reapply` while anything is unresolved. Any waiver
     reason must name the unresolved entry IDs.

     After reading the preview, apply the same completed plaintext file:

     ```sh
     remote_command="set -e; export AIHUB_DEPLOY_DIR=\$HOME/aihub-be AIHUB_EVIDENCE_HOST_DIR=/srv/aihub/restore-evidence; cd \$AIHUB_DEPLOY_DIR; ./scripts/ops/backups/restore-fence.sh evidence-run $service scripts/cli/cli.mjs restore:reapply --target $target --actor '<username>' --since '<Restore point ISO>' ${allow_empty_args[*]} --apply true"
     apply_output="$(mktemp "$work_dir/apply-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
     if ssh -T '<user>@<host>' "$remote_command" <"$plaintext" >"$apply_output"; then
       apply_status=0
     else
       apply_status=$?
     fi
     cat "$apply_output"
     if ! tail -n 1 "$apply_output" | grep -q '"event":"security_journal_reapply"'; then
       printf 'No replay summary: find the error and assume nothing completed. Keep the files for a rerun.\n' >&2
       exit 1
     fi
     if [[ "$apply_status" -ne 0 ]]; then
       printf 'Apply summary reports unresolved entries; keep the files for a rerun.\n' >&2
     fi
     ```

     Before cleanup, preserve the contacts and withdrawn lines from every
     preview and apply outside the work directory; the resulting file contains
     only ids and commands and is not deleted with the work directory:

     ```sh
     review_file="$(mktemp "./restore-journal-review-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
     for output in "$work_dir"/preview-* "$work_dir"/apply-*; do
       [[ -f "$output" ]] || continue
       grep -E '"event":"security_journal_(contacts|withdrawn_after_restore_point)"' "$output" >>"$review_file" || true
     done
     printf 'Contact and withdrawn lines saved to %s\n' "$review_file"
     ```

     The journal does not include platform operation suspensions or revoked
     Writing charts, and there is no CLI read command for either state. Check
     suspensions against the operator’s incident record and, if available, the
     audit rows in a newer readable database; the restored tables lack lost-window
     rows. Check revoked charts against the operator’s incident record and
     `writing_chart_revocation_audits` in a newer readable database, if available.
     The available mutation commands are
     `operation:suspend` and `writing:chart-revoke`; see
     [operation suspension](operation-suspension.md) for the suspension
     procedure.

     After `restore-reapply` is recorded or waived, remove the encrypted host
     copies and the workstation plaintext and encrypted files:

     ```sh
     set -euo pipefail
     ssh -T '<user>@<host>' "rm -rf -- \$HOME/restore-journal-$database"
     rm -rf -- "$work_dir"
     ```

   - `session-token-reset` — `token:invalidate-all --actor <you>` revokes
     every Refresh Token and Web Session and invalidates every outstanding
     password-reset, verification and invitation token (#2437).
   - `closed-account-reerase` — verify that every `closed` User Account whose
     erasure is not completed is erased, including when the dump predates the
     first journal entry. Lost window closures and erasures are handled by the
     preceding `restore-reapply` step. A restore must not make a closed User Account
     identifiable again
     ([ADR-0209](../adr/0209-user-account-closure.md)). List the `closed`
     account IDs in the restored database (before restoring any older
     dump, also list them in the newest dump you can still read) and run
     `user:erase --target <tier> --user <account-id> --reviewed true` for
     every such account. When a dump predates the closure, replay `user:close`
     with its recorded reason, then run `user:erase`.
     Resolve sole-owner refusals and incomplete erasure before lift. When
     an account to be closed is the only owner of a suspended
     Organization, closure is refused because ownership transfer is
     refused while suspended: restore the Organization, have the owner
     transfer ownership, suspend it again, then close the account.
   - `identity-cache-purge` — `identity:cache-purge --actor <you>` (#2437),
     after the baseline capture so surviving quota counters are captured
     first ([ADR-0265](../adr/0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md)).
   - `restore-evidence` — `restore:evidence --apply true --target production`
     (the tier being restored) plus
     `quota:reconcile --target <tier> --never-lower true`, so the restored
     database never lowers a surviving quota counter (#2440). Record it only
     once every remaining unknown is reconciled, or waived with a reason and
     the admission policy for it ([`restore-evidence.md`](restore-evidence.md)).

   Record each step as it completes, for example
   `./scripts/ops/backups/restore-fence.sh record session-token-reset`.

7. **Lift.** Reopen traffic in one step:

   ```sh
   ./scripts/ops/backups/restore-fence.sh lift
   ```

   `lift` refuses until every mandatory step is recorded or waived, at
   least 960 s (the 900 s User Access JWT lifetime plus 60 s skew) have
   passed since the last writer stopped — with no waiver — and each kept
   pre-restore database holds no replication slot while each live database
   holds exactly one. It then starts exactly the services recorded at
   fence time, waits for `/health`, removes the marker, restores the host
   schedule, runs one backup immediately, and appends the Restore point,
   writers-stopped time, lift time, measured data-loss window, downtime
   and waivers to `~/aihub-restore.log`, so the achieved RPO and RTO are
   recorded evidence. Run the usual post-deploy smoke checks after lift
   (`blue-green-host.sh status` refuses while fenced).

8. **Drop the kept database.** The rename keeps `aihub_pre_restore` (and
   `aihub_sandbox_pre_restore`) for investigation. Drop each within 7
   days so unbacked personal data and disk usage do not linger:

   ```sql
   DROP DATABASE aihub_pre_restore;        -- when aihub was restored
   DROP DATABASE aihub_sandbox_pre_restore; -- when aihub_sandbox was restored
   ```

Restoring onto a new cluster instead: role and grant recreation belongs
to #838 (see the cutover steps above); do not improvise it here.

## SSH access (#570)

### Operator workstation Postgres tunnel

Postgres is published on the Production host's loopback address at port 5433.
Keep the tunnel open in its own workstation terminal while an operator CLI
command uses it:

```sh
ssh -o ExitOnForwardFailure=yes -N \
  -L 127.0.0.1:15433:127.0.0.1:5433 <user>@<host>
```

The local listener is bound to loopback. Use `127.0.0.1:15433` in the
workstation's database URL and close the SSH session when the work is done.
The deploy account must have its normal SSH key access; this tunnel does not
publish Postgres on a public interface. See
[`sandbox-provisioning.md`](sandbox-provisioning.md) for prompting securely
for the control-plane URL.

### SSH server access

sshd on the production host accepts keys only.
`/etc/ssh/sshd_config.d/10-aihub-hardening.conf` sets these three options:

- `PasswordAuthentication no`
- `KbdInteractiveAuthentication no`
- `PermitRootLogin prohibit-password`

sshd reads that directory in name order and keeps the first value it finds,
so this file overrides `50-cloud-init.conf`, which turns passwords on.

OpenSSH's built-in `PerSourcePenalties` throttles repeated failures. It is on
by default from OpenSSH 9.8. It is part of sshd, so it survives a reboot
without fail2ban.

The deploy user's sudo rules do not cover sshd. Change the file through
Docker, which is root-equivalent, then validate and reload:

```bash
sudo -n docker run -i --rm --privileged --pid=host alpine:3.20 \
  nsenter -t 1 -m -u -n -i -p sh -c 'sshd -t && systemctl reload ssh'
```

Make any change to the sshd configuration in this order:

1. Keep a second SSH session open until a new login has been tested.
2. Arm a revert that runs unless you confirm the change. #570 used
   `systemd-run --on-active=300` to remove the file and reload sshd. It
   stopped that timer once the checks passed.
3. Test a new login with a key.
4. Confirm that
   `ssh -o PreferredAuthentications=none -o PubkeyAuthentication=no <user>@<host>`
   answers `Permission denied (publickey)`.
5. Confirm that `sshd -T` shows the new values.

**If no key works,** sshd cannot get you back in. The way back is the VPS
provider's web console, which does not go through sshd. The AIHUB maintainer
has no provider account: the team behind the `VietHXQ` account rents the VPS
and holds it. Ask them to open the console, remove the drop-in file, and run
`systemctl reload ssh`. Before that is needed, check whether another key
still works: the maintainer account has more than one key, and any account
that can run `sudo -n docker` can remove the file with the command above.

To give someone access, add their public key to `~/.ssh/authorized_keys` of
their account. A new account needs its key before its first login, because
password logins are refused. The first login with a new key raises
`AIHUBSSHNewKeyLogin`; see "SSH logins" in `container-watchdog.md`.

## Provision production Vault data

Use the repository helper with the production operator workflow. It writes the
runtime KV paths and never prints secret values. When
`database-pooler.json` is present, it also provisions a separate PgBouncer-only
AppRole and the pooler credential path:

```sh
AIHUB_VAULT_PROVISION_ALLOW=true \
AIHUB_VAULT_ENVIRONMENT=production \
AIHUB_VAULT_CREDENTIALS_DIR=/secure/aihub/production \
AIHUB_VAULT_AGENT_CIDR=172.16.2.1/32 \
  node ops/vault/provision-runtime-secrets.mjs
```

The Production directory contains `ai-speaking.json`, `ai-writing.json`,
`resend.json`, `user-access-jwt.json`, `seaweedfs.json`, `database.json`,
`redis.json`, `email-limits.json`, `email-outbox.json`, `web-session.json`,
`auth-mfa.json`, and `legacy-content-backend.json`, with only Production fields
(see `ops/vault/README.md`). It must not contain `sandbox-assertion.json`. Keep the directory mode `0700` and
remove it after installing the helper-generated role ID and Secret ID files at
`VAULT_ROLE_ID_FILE` and `VAULT_SECRET_ID_FILE`. When the optional PgBouncer
role is provisioned, the helper writes its Secret ID to
`AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE`; read the role ID directly to the
protected host path without printing either value.

Before provisioning `database-pooler.json`, export the four approved
`AIHUB_POSTGRES_POOL_MAX_*` values used by Compose. The helper checks that their
sum matches the AIHUB BE aliases' approved client pool maxima.

```sh
umask 077
vault read -field=role_id auth/approle/role/aihub-production-pgbouncer/role-id \
  > /srv/aihub/secrets/vault-role-id-pgbouncer
sudo install -m 0600 -o 10001 -g 10001 \
  <helper-secret-id-file> /srv/aihub/secrets/vault-secret-id-pgbouncer
sudo chown 10001:10001 /srv/aihub/secrets/vault-role-id-pgbouncer
sudo chmod 0600 /srv/aihub/secrets/vault-role-id-pgbouncer
```

The app runtime identity cannot read the PgBouncer bundle. The required flat
bundle shapes, including the
`client_secret` string in `web-session.json`, are documented in
[Vault bootstrap](../../ops/vault/README.md#policy-bootstrap).

`AIHUB_VAULT_AGENT_CIDR` is the address Vault records as the login source, not
the Agent container's IP. The Agent and Vault run on separate Docker networks,
so Docker NATs the connection to the Vault-side gateway first: on this host the
Agent is at `172.16.7.x` but Vault sees `172.16.2.1`. Read the value from a
rejected login in the Vault audit log.

The role is provisioned with `bind_secret_id=true` and a durable Secret ID
(no TTL, no use limit), so the Agent re-authenticates after a restart or a
revoked token. The CIDR still blocks logins from outside the VPS, but every
container on the host is NATed to that gateway; the Secret ID file is what
distinguishes the Agent from them ([ADR-0171](../adr/0171-vault-runtime-login-requires-a-secret-id.md)).
The helper mints it under a response wrap and writes it straight to the
operator-controlled `AIHUB_VAULT_SECRET_ID_FILE`. Each runtime role also gets a
12-per-minute login quota with a one-minute block; see
[login visibility](vault-runtime-secrets.md#login-visibility) for the audit
query that catches a single failed attempt.

Provisioning requires a non-root operator identity. For smoke checks, open a
separate Vault CLI session authenticated as the generated runtime AppRole with
both protected credential files, and keep the returned token only in that
shell's `VAULT_TOKEN`. Never print either credential or the token, and never
run the smoke check with the operator or root token:

```sh
export VAULT_TOKEN=$(
  printf '{"role_id":"%s","secret_id":"%s"}' \
    "$(tr -d '\r\n' < "$VAULT_ROLE_ID_FILE")" \
    "$(tr -d '\r\n' < "$VAULT_SECRET_ID_FILE")" \
  | vault write -field=token auth/approle/login -
)
```

Validate the policy before starting the application:

```sh
AIHUB_VAULT_SMOKE_ALLOW=true \
AIHUB_VAULT_SMOKE_AUTH_METHOD=approle \
AIHUB_VAULT_ENVIRONMENT=production \
  node ops/vault/vault-smoke.mjs
```

Run the smoke command from a Vault CLI session authenticated as the generated
non-root AppRole, not as the provisioning operator or a root token. The
Sandbox AppRole smoke check additionally verifies that every Production path
is denied.

## Provision Sandbox Vault data

Sandbox is its own Deployment secret realm
([ADR-0244](../adr/0244-sandbox-is-its-own-deployment-secret-realm.md)): its own
AppRole `aihub-sandbox-runtime`, its own Vault Agent `vault-agent-sandbox`, its
own rendered directory, and its own Redis `redis-sandbox`. No Sandbox container
mounts the Production directory, and the Production realm holds no Sandbox
field; each loader refuses a bundle that carries the other tier's field.

Use a separate credentials directory with Sandbox values only: the database
login `aihub_sandbox_runtime`, the `redis-sandbox` URL, and separate User
Access JWT, sandbox assertion, email-outbox, MFA, SeaweedFS, Resend and
web-session credentials. The `ai-speaking`, `ai-writing` and
`legacy-content-backend` bundles remain copies of the Production values until
#2481, #2482 and #2483 replace them. The helper refuses any other Sandbox value
that repeats a Production one, so the operator session also needs read access
to `secret/aihub/production/*`
([`ops/vault/README.md`](../../ops/vault/README.md)). Provision with a non-root
operator session:

```sh
AIHUB_VAULT_PROVISION_ALLOW=true AIHUB_VAULT_ENVIRONMENT=sandbox AIHUB_VAULT_CREDENTIALS_DIR=/secure/aihub/sandbox AIHUB_VAULT_AGENT_CIDR=172.16.2.1/32 AIHUB_VAULT_SECRET_ID_FILE=/srv/aihub/secrets/vault-sandbox-secret-id   node ops/vault/provision-runtime-secrets.mjs
```

Install the role ID at `VAULT_SANDBOX_ROLE_ID_FILE` with owner `10001:10001` and
mode `0600`, and create `AIHUB_SANDBOX_RUNTIME_SECRETS_HOST_DIR` with the same
owner and mode `0700`. Run `bun run vault:smoke` with
`AIHUB_VAULT_ENVIRONMENT=sandbox` as the Sandbox AppRole and with
`production` as the Production AppRole: each passes only when its own paths
are readable and every path of the other tier is denied.

### AIHUB Redis

Each Runtime tier has its own Redis (ADR-0245): `redis-production` and
`redis-sandbox` run the same pinned image on the `backend` network, publish
no port, and hold only state Postgres can rebuild. Each reads one config file,
readable only by the Redis user (owner `999:1000`, mode `0400`), at
`AIHUB_PRODUCTION_REDIS_CONFIG_FILE` and `AIHUB_SANDBOX_REDIS_CONFIG_FILE`:

```text
requirepass <generated password>
user aihub_exporter on ><exporter password> resetkeys resetchannels -@all +ping +info +client|setname +latency|latest +memory|stats
bind * -::*
port 6379
appendonly no
save 900 1
maxmemory 256mb
maxmemory-policy noeviction
```

The `redis-production` file also declares `aihub_email_limiter` with the
grant in `ops/vault/README.md`, so Sandbox reaches the shared email pace with
that user alone. Each app logs in as `default` on its own instance: put
`redis://:<password>@redis-production:6379/0` in the Production `redis`
bundle as `url`, and `redis://:<password>@redis-sandbox:6379/1` in the
Sandbox bundle as `sandbox_url`. The exporter's password map is described in
`docs/operations/aihub-observability.md`.

To rotate a Redis password without downtime, overlap the old and new one:

1. Add the new password to the user on the running instance with
   `ACL SETUSER <user> ><new>`. The user, `default` included, then accepts both
   passwords.
2. Put the new password in the config file, and in Vault or the exporter's
   password map.
3. Recreate the matching Vault Agent so it renders the new URL, then deploy so
   every app slot reconnects with it; recreate `redis-exporter` for its map.
4. Remove the old password with `ACL SETUSER <user> <<old>`, then confirm the
   config file and the running ACL agree with `ACL LIST`.

Probe each instance's memory and persistence policy after starting or changing
it, through its own `default` login inside the container, so the exporter's
limited user gains nothing (#1124):

```sh
for s in redis-production redis-sandbox; do
  docker exec aihub-production-$s-1 sh -c 'redis-cli -a "$(sed -n "s/^requirepass //p" /usr/local/etc/redis/redis.conf)" --no-auth-warning CONFIG GET maxmemory* appendonly save'
done
```

Each must report `maxmemory 268435456`, `maxmemory-policy noeviction`,
`appendonly no` and `save 900 1`; `AIHUBRedisMemoryAboveBound` alerts at 75%
of the reported `maxmemory`.

### Start the agents and Redis

CD never starts or recreates the Vault Agents or the Redis instances; app slots
start with `--no-deps` and need them running. Start them once, and again after
changing their configuration:

```sh
docker compose --env-file .env.production -f docker-compose.production.yml up -d --no-deps redis-production
docker compose --env-file .env.production -f docker-compose.production.yml   --profile sandbox up -d --no-deps vault-agent-sandbox redis-sandbox
```

Blue-green checks `vault-agent-sandbox` before every Sandbox deploy and
rollback, the same way it checks `vault-agent` for Production.

## Start the Vault-backed stack

Validate interpolation first; this does not start containers:

```sh
docker compose --env-file .env.production \
  -f docker-compose.production.yml config --quiet
```

For the AppRole authentication change, install both credentials before switching
the Agent configuration. Complete these steps in one maintenance window, before
the current Agent token reaches its maximum TTL
([ADR-0171](../adr/0171-vault-runtime-login-requires-a-secret-id.md)):

1. Provision the runtime role with `bind_secret_id=true` and a wrapped durable
   Secret ID. Install `vault-role-id` and `vault-secret-id` at the protected host
   paths with owner `10001:10001` and mode `0600`, and set `VAULT_SECRET_ID_FILE`
   in `.env.production`. Do not change the mounted HCL or Compose file yet; the
   running Agent keeps its token and the app keeps its rendered snapshot.
2. Validate interpolation with `docker compose ... config --quiet`, then copy the
   updated Agent HCL and Compose file to the host. The running Agent does not
   reload them yet.
3. Recreate only `vault-agent`. Confirm it authenticates and re-renders both
   documents, without printing any rendered value; the active app continues on
   its loaded snapshot. Check the audit log for failed runtime logins as in
   [login visibility](vault-runtime-secrets.md#login-visibility).
4. Only then deploy the application release. CD does not provision roles or
   credentials.

CD never recreates a Vault Agent. A rollout that changes the rendered document
schema must follow the coordinated release sequence below before changing
mounted files.

Build or pull the release and its separate signer image, start dependencies and
Vault Agent, then migrate and sign each enabled tier before starting the app:

```sh
docker compose --env-file .env.production -f docker-compose.production.yml build app
docker compose --env-file .env.production -f docker-compose.production.yml up -d vault-agent
docker compose --env-file .env.production -f docker-compose.production.yml --profile migration run --rm migrate
AIHUB_SIGNER_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_SIGNER_DIGEST docker compose --env-file .env.production -f docker-compose.production.yml --profile migration run --rm sign-contract
docker compose --env-file .env.production -f docker-compose.production.yml --profile migration --profile sandbox run --rm migrate-sandbox
AIHUB_SIGNER_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_SIGNER_DIGEST docker compose --env-file .env.production -f docker-compose.production.yml --profile migration --profile sandbox run --rm sign-contract-sandbox
docker compose --env-file .env.production -f docker-compose.production.yml up -d app
docker compose --env-file .env.production -f docker-compose.production.yml --profile sandbox up -d app-sandbox
# Replace api.example.com with AIHUB_PRODUCTION_HOST from .env.production.
curl --fail https://api.example.com/health
```

Set `AIHUB_SIGNER_IMAGE` to the CI-published signer digest on both signing
commands. CI/CD passes it automatically. Run the two Sandbox-profile commands
only when `AIHUB_SANDBOX_ENABLED=true`. Signing also grants the tier's runtime
roles read access to `prisma.signatures`; a signing or grant failure blocks
cutover.

### Adding the standalone MFA keyring

The MFA cipher reads `/run/secrets/aihub/auth-mfa-secrets.json`, separate from
the strict `runtime-secrets.json` document. Prepare it before the first release
that writes MFA state:

1. Add the read path from `ops/vault/policies/aihub-production-runtime.hcl` to
   the production runtime policy and provision
   `secret/aihub/production/auth-mfa` with `current_key_id` and `keys`.
2. Add
   `AIHUB_AUTH_MFA_SECRETS_FILE=/run/secrets/aihub/auth-mfa-secrets.json` to
   `.env.production`. Copy the new Agent HCL and template to the host, then
   recreate only `vault-agent` so it starts rendering the separate keyring.
3. Check that the keyring file exists, the Agent authenticated recently, and
   the existing runtime and connection documents are unchanged. Do not print
   any key values. The running N-1 app ignores the new file and its environment
   variable, so it can keep serving during this preparation.
4. Merge and deploy the writer release only after those checks. The deployed
   #489 reader skips the new outbox kinds until the writer is present.

Rollback to N-1 can leave the separate keyring file, Agent template, and Vault
read grant in place. The old image ignores them, and the MFA migrations are
additive; do not delete factor data or key versions during an image rollback.

### Release order when a rollout adds a runtime secret

A new key in a strict Vault document ships reader-first
([ADR-0128](../adr/0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md)):
one release teaches the runtime-secret or connection loader to accept the key as
optional, and the Agent template and rendered document gain it only after that
release is deployed. The cutover below is the recorded procedure for the Web
Session key, which predates the rule. Use it for a new key only when an accepted
exception says why a reader-first release is impossible.

The CI N-1 gate rehearses the strict case on every release. It boots the
previous image against a document with one added fixture key, records whether
that image refuses or tolerates it, scans the output for the fixture value, then
restores the previous document and proves the previous image ready again. Both
image SHAs are in the gate summary.

CD deploys `main` without restarting `vault-agent` or `vault-agent-sandbox`.
The new image must have its required
secrets at startup, but the rendered document must also remain valid for every
image still using it. The pre-Web-Session image rejects the new
`web-session` root key, so rendering that key while an old container can restart
is unsafe. Production and staging use the following coordinated cutover, with
planned downtime for the application:

For #438, both tiers read the one dedicated `email_send_rate_url` from
`secret/aihub/shared/email-limits`. Verify Resend's account `limit` and
`duration`, then set the positive `AIHUB_EMAIL_SEND_RATE_LIMIT` and
`AIHUB_EMAIL_SEND_RATE_DURATION_MS` values in `.env.production` before the
cutover. The connection loader rejects unknown fields, so do not render the new
`redis.json` shape while an old app image might restart. Restore the old
connection template and rendered document before restarting an old image during
rollback.

For #375, prepare the same email_send_budget_url and AIHUB_EMAIL_DAILY_SEND_BUDGET
for Production and Sandbox alongside the #438 connection bundle. The
email-budget PostgreSQL login must be granted access after migration 0044 has
run on the shared Production database. Validate the account plan and daily and
monthly limits in the email-outbox runbook before enabling the application.

1. Provision the new KV bundle and its read policy first. Keep the live Agent
   templates and rendered documents unchanged; keep new templates outside the
   Agent's mounted paths until the cutover. Record the previous image digest and
   preserve its non-secret templates and deployment manifests for rollback.
2. Hold automatic CD **before merging** and wait for any running deployment to
   finish. Disable the CD workflow for this operator-managed release, or hold it
   with deployment protection before its manifest-sync step. CD copies templates
   into the Agent's mounted paths, so holding only app startup is too late.
3. Merge, wait for successful CI, and pull the verified immutable release image.
   Keep CD held; the old image and compatible secret document continue serving
   while the new image is prepared.
4. Enter the maintenance window. Suspend scheduled CLI jobs and wait for old jobs
   to finish. Explicitly stop every old-image consumer of the shared document:
   `app` and, when enabled, `app-sandbox`. Use Compose `stop` so
   `restart: unless-stopped` cannot restart them against the new document.
5. With old consumers stopped, install the new deployment manifests and Agent
   templates, then recreate `vault-agent` so it loads the new bind-mounted files.
   Confirm both documents render, the `web-session` bundle has a non-empty
   `client_secret`, and recent authentication
   or renewal is logged. Check without printing secret values, using
   [Checking deployed state](#checking-deployed-state); a running container alone
   is not evidence of authentication.
6. Run migrations with the verified new image and replace the stopped application
   containers with that image. Use `--no-deps` only after the Agent checks above,
   as CD does. Check production and enabled sandbox health, then resume CLI jobs
   and automatic CD for the same release.

For rollback, keep CD and CLI jobs held and stop the new application containers
first. Restore the previous Agent templates and manifests, recreate the Agent,
and confirm it has rendered the old-compatible document **without** the
`web-session` root key before starting the previous image. Rolling back only the
image leaves the old reader unable to boot. Do not delete database data as part
of this secret-document rollback.

The Customer Web BFF client secret authenticates the Web Session route group's
`X-AIHUB-Client-Secret`. Production and staging refuse to boot without its
rendered bundle; missing development/test configuration makes the routes answer
`503` rather than admitting every caller.

#### Sandbox Web Session client-secret cutover (#2375)

The Sandbox has its own `web-session` value
([ADR-0273](../adr/0273-sandbox-web-session-client-secret-is-tier-specific.md),
amending ADR-0244 decision 6). The Sandbox Customer Web BFF runs as a separate
`frontend-sandbox` runtime service on the same frontend image as Production,
with its own `AIHUB_WEB_SESSION_CLIENT_SECRET` read at runtime from a host
secret file; it is not part of the image or the browser bundle. Production
keeps its existing `frontend` service and value. The Sandbox nginx host and
`CUSTOMER_WEB_SANDBOX_BASE_URL` are the separate runtime boundary on the AIHUB
side. Sign-in on each BFF reaches only its own tier's host.

The demo pages are the exception (AiHub-Frontend#159). The Production
`frontend` service also calls the Sandbox host when a visitor uses a Sandbox
key, so it holds the Sandbox value as `AIHUB_SANDBOX_WEB_SESSION_CLIENT_SECRET`,
in a host secret file of its own. The Sandbox value therefore has three holders:
Vault, `frontend-sandbox` and `frontend`. **Every rotation of the Sandbox value
must update all three.** Otherwise the Sandbox answers `UNAUTHORIZED` to every
demo call from the Production site, whatever key the visitor uses. In a
reader-first rotation
([ADR-0282](../adr/0282-bound-web-session-client-secret-attempts-and-rotate-within-a-tier.md)),
switch and check both BFF services before removing the previous value. Only
Vault and `frontend` hold the Production value.

The cutover is one maintenance window with no dual-secret acceptance period:

1. Generate one Sandbox value of at least 32 random bytes
   (`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`)
   and write it both to the host file the `frontend-sandbox` service reads and to
   `/secure/aihub/sandbox/web-session.json` for the Vault helper. Vault is the
   canonical record; the host file is the BFF's delivery surface. Never paste the
   value into an issue, chat, log or repository.
2. Provision the Sandbox KV bundle with the Provision Sandbox Vault data command
   above.
3. Stage the `frontend-sandbox` service configuration, recreate it, and
   health-check it before touching the AIHUB Sandbox realm.
4. Recreate `vault-agent-sandbox` so the Sandbox document renders the new value,
   then restart `app-sandbox` (and its standby slot).
5. Run the probes below in the same window.

Record evidence of all of these: the Sandbox and Production `web-session`
`client_secret` values differ (compare hashes or equality, never the values);
Sandbox sign-in succeeds with the new value; the Sandbox refuses a Web Session
request signed with the Production value; Production sign-in still succeeds with
its own value; and `AIHUB_VAULT_ENVIRONMENT=sandbox bun run vault:smoke` denies
every Production path. Record only statuses, request IDs, timestamps, hashes or
equality results, and deployment identifiers.

The cutover is forward-fix only. If a step fails, stop and repair forward with a
new or retained Sandbox value and a matching `frontend-sandbox`/Vault pair; do
not restore the old shared value, which would recreate the ADR-0244 exception.
Cross-site CSRF tokens derived from the client secret
([ADR-0157](../adr/0157-cross-site-bff-csrf-contract-for-the-refresh-cookie.md))
become invalid for Sandbox, so affected holders sign in again.

The `vault-agent` healthcheck requires all three rendered bundles and a reachable
`metrics_only` listener bound to the Agent container's loopback. This listener
does not add capabilities to the runtime AppRole. Healthcheck output names the
failure without printing metric payloads or credentials. The deployed Agent's
metrics response does not currently include the documented
`vault.agent.authenticated` gauge, so CD verifies that the container is running,
both bundles are present, and an auth or renewal log occurred within the last
hour instead of trusting that false-negative health state.

To inspect the Agent manually, verify all three bundles and that its metrics listener
responds. Compose health alone is not evidence of authentication:

```sh
vault_container_id="$(sudo -n docker compose --env-file .env.production \
  -f docker-compose.production.yml ps -q vault-agent)"
sudo -n docker inspect --format '{{json .State.Health}}' "$vault_container_id"
sudo -n docker exec "$vault_container_id" sh -ec \
  "test -s /run/secrets/aihub/runtime-secrets.json && \
   test -s /run/secrets/aihub/auth-mfa-secrets.json && \
   test -s /run/secrets/aihub/connection-secrets.json && \
   test -s /run/secrets/aihub/email-wal-secrets.json && \
   wget -q -T 2 -O /dev/null 'http://127.0.0.1:8220/agent/v1/metrics?format=prometheus'"
```

The command verifies that the metrics listener responds; it does not prove
authentication. A successful `vault status` is not evidence of Agent
authentication; it reports Vault server state. CD uses `--no-deps` for
migrations and app startup only after its direct bundle and recent-auth checks,
so Compose's stale health state cannot block a release. Agent restarts remain
operator-managed.

The migration container is one-shot. Do not run `docker compose down -v`; the
Postgres and Redis data belong to the existing VPS stacks. Back up the existing
`aihub` database before running a new migration set.

## The public edge

nginx on the host terminates TLS for every site on this VPS and proxies AIHUB to
`127.0.0.1:${AIHUB_APP_PORT}` for production and
`127.0.0.1:${AIHUB_SANDBOX_APP_PORT}` for sandbox. This Compose stack publishes
no public port and contains no reverse proxy; an earlier containerized proxy
service never ran here and was removed after it failed a release by trying to
bind port 80 against nginx.

**This VPS is shared.** `/etc/nginx/sites-enabled/` serves eleven sites, most of
them unrelated to AIHUB, and `docker ps` lists around twenty containers from
several projects. Taking port 80 or 443 from nginx takes those sites down with
it. Do not stop nginx, do not add a container that binds those ports, and do not
"free up" a port that appears to be in use. AIHUB owns only its API and Sandbox
virtual hosts, [`ops/nginx/00-aihub-log-format.conf`](../../ops/nginx/00-aihub-log-format.conf),
and its access-log rotation file; the other hostnames and their Certbot blocks
stay operator-managed.

### Managed nginx configuration

The operator-managed `/etc/nginx/conf.d/aihub.conf` retains the apex frontend,
Certbot redirects, and legacy alias. CD manages the API and Sandbox virtual
hosts, `/etc/nginx/conf.d/00-aihub-log-format.conf`, and
`/etc/logrotate.d/aihub-access`. On a host being migrated to these managed
files, perform this one-time migration during a supervised change window:

1. Back up `/etc/nginx` and capture current behavior of both AIHUB hosts and at
   least one unrelated site.
2. Copy only the TLS and port-80 `api.aihubproduction.com` server blocks into
   `/etc/nginx/conf.d/aihub-api.conf`. Preserve the frontend/apex blocks,
   Certbot redirects, and `aihub-api.aihubproduction.com` alias in `aihub.conf`.
3. If `nginx -t` reports `aihubproduction.com` or
   `www.aihubproduction.com` conflicting on port 80, inspect the active blocks
   with `sudo nginx -T`. On this VPS, `/etc/nginx/sites-enabled/aihub` was a
   stale HTTP proxy for those names, duplicating the canonical redirects in
   `conf.d/aihub.conf`. Back up the file and disable only that stale port-80
   block after confirming the canonical redirects remain enabled. Do not
   disable the apex TLS/frontend blocks in `conf.d/aihub.conf` or change other
   sites. Stop and investigate if the warning names another host or file.
4. Run `sudo nginx -t`, reload once, then verify apex and `www` HTTP redirect
   to HTTPS, `/health` on both AIHUB hosts,
   `/metrics` and `/ready` return 404, and the unrelated site still works.
   Probe the public grading route without an API key; it must return the app's
   JSON `401` without dispatching to the provider or consuming quota:

   ```sh
   response_file="$(mktemp)"
   status="$(curl -sS -o "$response_file" -w '%{http_code}' -X POST \
     https://api.aihubproduction.com/v2/ielts/speaking/questions/grade)"
   test "$status" = 401
   jq -e 'has("error")' "$response_file" >/dev/null
   rm -f "$response_file"
   ```

   Do not expect this `401` to be gzip-compressed: stock nginx's gzip filter
   only accepts status 200, 403, and 404. CI verifies compressed `200` verdict
   responses and `Vary: Accept-Encoding` using the captured fixture.

5. Confirm `logrotate` is installed, prepare the staging directory, and install
   the reviewed helper as root before enabling its CD invocation.

Production cleanup completed 2026-10-10: the stale port-80 block in
`/etc/nginx/sites-available/aihub` was disabled; its symlink remains enabled but
contains no server block. The canonical redirects and frontend TLS blocks stay
in `conf.d/aihub.conf`. After reload, `nginx -t` was clean, apex and `www` HTTP
returned 301, and Production, Sandbox, and an unrelated site's HTTPS health
probes returned 200.

```sh
sudo install -d -o <deploy-user> -g <deploy-user> -m 0750 \
  /var/lib/aihub-nginx-staging
sudo install -o root -g root -m 0755 ops/nginx/aihub-nginx-apply \
  /usr/local/sbin/aihub-nginx-apply
```

Add exactly this sudoers command for the deploy user using `visudo`:

```sudoers
<deploy-user> ALL=(root) NOPASSWD: /usr/local/sbin/aihub-nginx-apply
```

CD stages the API config, the HTTP-context log format, both logrotate policies,
the rsyslog receiver config, and, when `AIHUB_SANDBOX_ENABLED=true`, the
Sandbox config in `/var/lib/aihub-nginx-staging`. The no-argument root-owned
helper manages the two AIHUB virtual hosts, the AIHUB log-format include, both
AIHUB logrotate files, and `/etc/rsyslog.d/30-aihub-app-logs.conf`. It creates
or tightens the four fixed AIHUB log files without truncating them, validates
logrotate, rsyslog, and nginx, then restarts rsyslog only when its config
changes and reloads nginx. It restores the previous config files if install,
validation, or reload fails. With Sandbox disabled, it removes only
`/etc/nginx/conf.d/sandbox.conf`. The deploy script requires the helper's
`AIHUB_HOST_CONFIG_VERSION=6` marker before changing app containers; an older
installed helper stops the release before the logging-driver migration.
Operators review and install helper updates; CD cannot replace its code. The
helper verifies staged root-run rsyslog and logrotate configs against pinned
SHA-256 values. If a config update fails, it keeps the active logs and
restrictive permissions; rollback never deletes records or restores a broader
mode. The existing exact no-argument sudoers entry remains unchanged.

A deploy re-renders nginx from the synced template only for the tier it
deploys. The other tier keeps its live policy, retargeted to its active slot
only. If a tier has no live config, its template renders as before. Before a
cutover the helper keeps the live config of the release being replaced, so a
rollback has a known-good policy even for releases that predate this retention.
See [Roll back a blue-green release](#roll-back-a-blue-green-release).

Both AIHUB hosts write to `/var/log/aihub-access.log`; this does not change the
shared `/var/log/nginx/access.log` or another site's logging. Each JSON record
contains only the observed IP, upstream `X-Request-Id`, method, path without
the query string, status, whether the request completed
(`$request_completion`), and the response bytes sent (`$bytes_sent`, #406). The path is normally `$uri`; for a request line
nginx rejects before selecting a location, it is the method and path parsed
from that line. `/etc/logrotate.d/aihub-access` rotates daily
with numeric archive names, a 10 MiB `maxsize` threshold, `maxage 28`, and up
to four rotated generations. Numeric names keep the existing `.1` and `.2.gz`
archives in the same retention chain; date-stamped names would leave those
archives outside logrotate's age and generation matching. `ifempty` makes the
daily age sweep run even when the active file is empty. A rotated segment
covers at most one day's records; allowing nearly one day before rotation and
nearly one day until the next age sweep, the 28-day rotated-file limit expires
each record in under 30 days when the host's daily logrotate timer runs. The
four-generation count limit can expire records sooner. The helper creates the
active file as `root:adm` mode `0640` (or tightens those permissions without
truncating existing records); logrotate uses the same mode after rotation.
The active file may exceed the threshold between host logrotate runs.

Production and Sandbox application records go to separate files,
`/var/log/aihub-app-production.log` and `/var/log/aihub-app-sandbox.log`. Docker
sends only those services to rsyslog over `tcp://127.0.0.1:1514`; the receiver
binds to loopback and accepts only the fixed Production/Sandbox tags. Its
output template prefixes each message with the receiver's Unix timestamp and
microseconds while preserving the JSON message payload unchanged. Other Compose services retain
`json-file` with `max-size: 10m` and `max-file: 3`. The app
files rotate daily with a 10 MiB threshold, `maxage 28`, and two rotated files
(three generations including the active file). Size and generation limits can
expire records sooner; each 28-day rotated-file limit expires records within
30 days when the host's daily logrotate timer runs. Files are `syslog:adm`
mode `0640`; the same mode is recreated after rotation. Docker's dual-logging
cache is disabled, and each app container uses a bounded 16 MB non-blocking
buffer; `docker logs` does not read these app services. When rsyslog is
unavailable or its buffer is full, messages can be dropped instead of blocking
application output.

Do not enable this CD step until migration and bootstrap are complete. The API
and Sandbox configs keep the 27 MiB request ceiling, 75-second proxy timeouts,
forwarding headers, HSTS, hidden nginx version, and edge 404s for `/metrics`
and `/ready`. nginx sets both `Host` and `X-Forwarded-Host`; the latter must not
pass through caller input because the app resolves its runtime environment from
the hostname. They carry the routed `$host`, except for a Sandbox key on the API
hostname, which gets the fixed Sandbox hostname
([routing](sandbox-provisioning.md#sandbox-keys-on-the-production-hostname)).

Speaking gzip is scoped to JSON responses from the two grading routes. The
multipart audio request passes unchanged, and request buffering is disabled
only for raw multipart grading. CI checks the actual nginx locations with the
captured verdict fixture and no provider call. The app sets
`Cache-Control: no-store` on both grading routes for privacy.

Each AIHUB server block also refuses per-address request floods at the edge
(#455): a general zone well above the in-application per-user budgets, a
stricter zone for the `/v1/auth/` prefix, dedicated zones for the `/embed/`
prefix (7200/min, burst 1200, 400 concurrent requests; ADR-0283, #2598) sized
for 400 cold-cache learners behind one address so iframe traffic neither hits
nor spends the shared API allowance, 429 refusals in the application
error envelope, and upstream keepalive to the app. The zones, values, and
reasoning live in `ops/nginx/aihub-api.conf` (mirrored in `sandbox.conf`) and
are summarized in `ops/nginx/README.md`; refusals are visible as 429s in
`/var/log/aihub-access.log`. On the API hostname the limits are counted per tier
as well as per address. nginx refuses to reload a zone whose key changed under
the same name, and `nginx -t` accepts it, so rename a zone when changing its
key. A deploy renders the named upstream's `server`
line for the slot it routes to and reads the active slot back from that line,
so a retained pre-#455 config (direct `proxy_pass` ports) still parses.

The workflow step is gated by the repository Actions variable
`AIHUB_MANAGED_NGINX`. Leave it unset during initial rollout; set it to the
string `true` only after the supervised migration, staging directory, helper,
and sudoers entry have been verified. This lets normal app deployments proceed
while the operator-owned cutover is pending.

### Unix socket ingress (optional)

By default nginx reaches the app through the slot's published loopback port.
Setting `AIHUB_SOCKET_DIR` in `.env.production` makes the apps also serve on a
Unix socket in that host directory and makes nginx use it. Over a socket the
caller address is the entry nginx appended, resolved from the socket peer alone,
so no host process can present itself as the proxy by connecting to a port.

Prepare the directory once, before setting the variable. The app runs as UID/GID
`10001`, and nginx's worker user must be able to connect, so the directory needs
a group both share (replace `<nginx-group>` with the worker's group):

```sh
sudo install -d -o 10001 -g <nginx-group> -m 2770 /srv/aihub/socket
```

Then add `AIHUB_SOCKET_DIR=/srv/aihub/socket` to `.env.production` and deploy as
usual. Each slot creates `<service>.sock` there (`app`, `app-slot-b`,
`app-sandbox`, `app-sandbox-slot-b`) with mode `0660`.

What changes, and what does not:

- A container started with the socket listens on TCP only on its own loopback
  (health checks and `/ready` use that), so its published port no longer leads to
  the app. The deploy script therefore renders nginx per slot: a slot whose
  container was started with the socket gets its socket path, and a slot whose
  container predates it (the one a rollback returns to) keeps its port.
- The first deploy after setting the variable switches the candidate slot to the
  socket and leaves the live slot on its port. After the next successful deploy
  both tiers are on sockets.
- `ops/status.sh` reads either form, so "Checking deployed state" works before and
  after.
- To go back, unset `AIHUB_SOCKET_DIR` and deploy. The new slot starts on its
  port, and the deploy script reads the old socket config while it switches.
- `AIHUB_TRUSTED_PROXY_IP` is still required and is ignored on a socket.
- If nginx cannot connect (`502` with `Permission denied` in the nginx error
  log), the directory group or its mode is wrong. The deploy's edge probe fails
  and the rollout rolls back.

### Publishing another hostname

Hostname and certificate changes on the shared VPS are operator-run. The
commands below are examples for that supervised operator process; the deploy
identity must not receive sudo access to Certbot, root editors, or general
nginx/systemctl commands.

certbot cannot create a server block, only attach a certificate to one that
already exists. Running `certbot --nginx -d <new host>` first obtains the
certificate and then fails to install it:

```
Could not automatically find a matching server block for <new host>.
Set the `server_name` directive to use the Nginx installer.
```

So write the block first, then let certbot fill in the TLS lines — or write
them against the certificate paths certbot reports. The Sandbox block is
versioned in `ops/nginx/sandbox.conf` and installed by the managed helper after
the migration and bootstrap above.

The sequence:

```sh
cp -r /etc/nginx ~/nginx-backup-$(date +%Y%m%d-%H%M%S)   # rollback point
sudo certbot --nginx -d <new host>                        # obtains the cert
sudo nano /etc/nginx/conf.d/<name>.conf                   # write the block
sudo nginx -t && sudo systemctl reload nginx
```

DNS must already point at this VPS or certbot cannot complete the challenge.

Verify afterwards that the new hostname answers **and** that an unrelated site
still does. One reload serves every site on this box.
Setting `AIHUB_SANDBOX_HOST` in `.env.production` only teaches the application
to recognise the hostname; without the nginx block, nothing reaches it. The
sandbox block must point at `AIHUB_SANDBOX_APP_PORT`, never at the production
port, or the data boundary is bypassed at the edge.

Never add a wildcard or default server block. nginx refusing an unknown
hostname is what makes the application's environment binding trustworthy —
`Host` is client-supplied, and the edge serving only names it was given is the
half of that guarantee the application cannot enforce itself.

### Disabling the sandbox tier

Set `AIHUB_SANDBOX_ENABLED=false` and remove `AIHUB_SANDBOX_HOST` and
`AIHUB_SANDBOX_ORG_IDS` together. Before the deployment stops the Sandbox app,
set `~/aihub-monitoring/sandbox-targets/targets.yml` to `[]` on the monitoring
host so its file-based scrape target is removed. The next `main` deployment
removes the managed nginx Sandbox file and stale `app-sandbox` container. It
does not drop `aihub_sandbox`; retain that database until its backup and
disposal have been approved separately.

## Container stdout and stderr logs (#363)

The four runtime app services (`app`, `app-slot-b`, `app-sandbox`, and
`app-sandbox-slot-b`) send stdout/stderr to the local AIHUB syslog receiver.
Production and Sandbox tags route to separate JSON-message files. Each tier's
file rotates daily at 10 MiB with `maxage 28` and two rotated generations; the
daily host logrotate timer expires each record within 30 days, while size and
generation limits may expire records sooner. Docker's dual-logging cache is
disabled, and each app container uses a 16 MB non-blocking buffer, so
`docker logs` does not read these app services and messages may be dropped if
the receiver remains unavailable until that buffer fills.

All other Compose services keep Docker's `json-file` driver with `max-size:
10m` and `max-file: 3`, at most 30 MB per container. CI renders the complete
Compose file and fails if an app service has a different driver/buffer/tag or
an unrelated service loses its JSON-file bounds. The local app files and
`deploy-logs/` snapshots described below are separate copies.

The blue-green migration refreshes the stopped rollback slot with its retained
Compose file and uses Compose's `!override` tag to replace only its logging
configuration. Docker Compose 2.24.4 or newer is required; deployment preflight
checks this before it changes application containers.

Before the first deployment that applies these options, record the host's
existing Docker log defaults on #363. Record only the logging keys (or that the
file is absent), not unrelated daemon settings:

```sh
sudo python3 -c 'import json,pathlib; p=pathlib.Path("/etc/docker/daemon.json"); print("absent" if not p.exists() else json.dumps({k: json.loads(p.read_text()).get(k) for k in ("log-driver", "log-opts")}, sort_keys=True))'
sudo docker info --format 'default_log_driver={{.LoggingDriver}}'
```

After deployment, inspect the actual container settings and record the output
on #363. Existing containers keep their previous logging configuration until
they are recreated; the blue-green cutover recreates the stopped rollback slot
under the syslog driver after saving its last 24 hours.

```sh
for id in $(sudo docker ps -aq --filter label=com.docker.compose.project=aihub-production); do
  sudo docker inspect --format 'service={{index .Config.Labels "com.docker.compose.service"}} driver={{.HostConfig.LogConfig.Type}} options={{json .HostConfig.LogConfig.Config}}' "$id"
done
```

The four app services must show `syslog`, `syslog-address=tcp://127.0.0.1:1514`,
`cache-disabled=true`, `mode=non-blocking`, `max-buffer-size=16m`, and the tier's
fixed tag. Other services must show `json-file`, `max-size=10m`, and
`max-file=3`.

## Verify and operate

### Pending registration expiry

A registration that is never verified would hold its email and username for
ever, so `registration-sweep` deletes it, with its identity and verification
tokens, once seven days have passed since it was made or last replaced by a new
registration for the same email (ADR-0123). A registration that recorded a
Legal Acceptance is the exception: its evidence is append-only, so the account
is kept and its email and username stay reserved (ADR-0285). The window is
`PENDING_REGISTRATION_LIFETIME_MS` in
`src/modules/auth/accounts/application/expire-pending-registrations.ts`;
changing it is a code change and a deploy. A run deletes in batches of 500 and
stops after 100 batches, so a larger backlog finishes on the next day.

Each run prints one line of counts, with no address or username:

```text
{"deleted":4,"batches":1,"retained":0}
```

`deleted` is how many expired registrations went; `retained` counts expired
pending accounts that an Organization Membership (a pending account attached as
a first owner, ADR-0045) or a Legal Acceptance (ADR-0285) keeps alive, so their
retention is visible without blocking the sweep. An account both keep counts
once. A nonzero `retained` is expected, not a failure: those accounts are
skipped, and the rest of the batch is still deleted (#1041). Expect it to grow
as clients send `legal_acceptance` at registration.

To run it by hand, use the operator command form in
[Incident response](incident-response.md) with `registrations:sweep` and no
options. A pending account a Membership or a Legal Acceptance retains is
skipped, so it does not fail the run on the foreign key and starve the rest of
the batch.

### Checking deployed state

`ops/status.sh` reports, for the production and Sandbox containers, the commit
each runs, its state and health, `/health` and `/ready` probes from inside the
container, its restart count, and the number of error-like log lines since it
started. It changes nothing. Nothing is installed on the host; the script
travels over stdin, and the host user needs the same `sudo -n docker` access the
deploy uses:

```sh
ssh <user>@<host> 'bash -s -- <expected-commit-sha>' < ops/status.sh
```

Pass the commit you expect (for example `git rev-parse origin/main`) and a
container on any other commit is reported `FAIL` with `expected=<short-sha>` at
the end of its line, so "is the latest code live?" has a yes-or-no answer. Pass
the full SHA of the commit you pushed, not `HEAD`: in a checkout other agents
commit to, `HEAD` can already be a later, undeployed commit. The exit status is 1 when any container is missing, not
running, not healthy, failing either probe, or on another commit. A non-zero
`errors=` count is not a failure by itself: read those lines, because they
include real errors such as a downstream contract violation. If the log driver
does not expose `docker logs`, the script reports `errors=unavailable` instead
of counting the driver's own error response as an application error.

A green CD run does not prove a deploy. CD ships only the newest commit on
`main` that CI runs on: the run for an older commit finishes `success` after
logging `Target <sha> was superseded by <sha>; skipping host contact (<reason>)`,
and touches nothing, because the later push has its own CI and CD run. A later
commit that changes only files the CI `push` filter skips (Markdown outside its
path list) does not supersede the target: CI never runs for it, so the target
deploys and the log says `all skipped by the CI push filter` (#1430). If the
filter cannot be read at `main`, the target stays superseded. Read the reason in
the `Reject a stale CI revision` step, and confirm the result with
`ops/status.sh`.

Use an SSH key for this, not a password: a credential pasted into a chat or a
ticket stays in its history.

Legacy `json-file` container logs are saved before replacement as a bounded
snapshot of at most 20 MB and the last 24 hours in `deploy-logs/` (directory
mode `700`; snapshot mode `600`). The daily monitored `prune` host job filters
each snapshot by its embedded Docker timestamp and removes entries older than
28 days; unparseable lines are removed. With the 24-hour capture window and
daily pruning, retained snapshot records stay under 30 days. Saving remains
best effort and does not block a release. Syslog-backed app containers need no
snapshot because their persistent tier file survives container replacement.
These snapshots also contain request IPs after #450 and must be included in
#287's personal-data and retention record.

### Diagnosing unmatched API 404s

A `request_completed` event with `route: "unmatched"` and `http_status: 404`
means Fastify did not match the request to an application route. AIHUB returned
its normal client-facing `NOT_FOUND` response (`outcome: "client_error"`). This
is a route miss, not a failure in a matched handler or a downstream service. A
matched route that returns 404 has its route template in `route` and needs to
be diagnosed against that route. An Nginx-generated 404 does not reach the app
and therefore has no AIHUB `request_completed` event.

The completion event intentionally has no raw path, query, or body. Its
AIHUB-generated `request_id` is returned in `X-Request-Id` and shared with the
AIHUB nginx access record. Use that identifier to join the event to the path
and status logged by nginx. The event also has `client_ip` and
`client_ip_source`; `customer_web_bff` identifies the BFF address after its
client-secret guard succeeds. A failed guard is classified from the network
path as `nginx` or `direct_peer`. #436 completed the BFF forwarding contract on
2026-10-13. Auth consumes that forwarded visitor address for selected rate
limits, while completion logs continue to record the observed BFF address. Follow
[the caller and visitor lookup procedure](aihub-observability.md#find-the-observed-caller-by-request-id)
for source attribution and evidence limits.

Production and Sandbox events come from separate app files, and an unmatched
request may not have an `environment` field. The lookup below checks both
local syslog files, any still-running legacy `json-file` containers, and
retained `deploy-logs/` snapshots by request ID.

Run the lookup from the AIHUB deployment directory. It searches active and
rotated `/var/log/aihub-app-production.log*` and
`/var/log/aihub-app-sandbox.log*` files, legacy Docker logs for `json-file`
containers, retained snapshots under `deploy-logs/`, and active or rotated
AIHUB nginx access logs. Syslog-backed app containers have no Docker dual-log
cache, so `docker logs` is unavailable for them. The lookup prints only the
application route/status/outcome with caller IP/source and nginx
method/path/status with caller IP for the exact request ID. A missing record or
incomplete access/address evidence is reported separately. Run the command
below with the exact request ID to establish the match.

```sh
./scripts/ops/logs/request-log-lookup.sh req_01ARZ3NDEKTSV4RRFFQ69G5FAV
```

Run it as an account that already has access to `deploy-logs/` and the
`/var/log/aihub-*.log*` files; app logs are `syslog:adm` and Nginx logs are
`root:adm`, both mode `0640`. The script uses non-interactive sudo to inspect
container log drivers and read legacy Docker logs; it does not elevate file
access. Do not run the whole command with sudo to bypass those permissions.

An nginx-generated response does not have an AIHUB request ID because it never
reached the application; its access record therefore has an empty `request_id`.

### Optional request tracing

The restricted trace path is deployed at
`https://otel.aihubproduction.com/v1/traces`. Set
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` in `.env.production` to that HTTPS URL.
The monitoring host's TLS reverse proxy forwards that route to Tempo's
loopback OTLP/HTTP receiver and accepts only the fixed Production egress IP,
shared by Production and Sandbox. It does not accept OTLP from arbitrary
Internet clients. Production and staging reject a non-empty endpoint whose
scheme is not `https:`; local development and tests may still use HTTP. Verify
DNS, the TLS route, and the source-IP allowlist before enabling the value, and
leave it blank while any of those are unverified. `otel-collector` is not a
running service. `app` and `app-sandbox` use the same endpoint setting. The
Grafana UI uses a separate HTTPS hostname and still requires Grafana login.

Each trace contains a Fastify request span and child spans for ioredis, Postgres,
and Undici downstream calls. The root span records the route template, generated
request ID, method, and response status. Redis arguments, SQL text beyond the
operation name, downstream URL credentials and query values, request bodies,
credentials, and baggage are not exported.
OTLP export is batched asynchronously and is not awaited by the request path.

After changing the endpoint, recreate the app containers:

```sh
docker compose --env-file .env.production \
  -f docker-compose.production.yml up -d --no-deps app
docker compose --env-file .env.production \
  -f docker-compose.production.yml --profile sandbox up -d --no-deps app-sandbox
```

```sh
docker compose --env-file .env.production \
  -f docker-compose.production.yml \
  --profile sandbox ps
docker compose --env-file .env.production \
  -f docker-compose.production.yml \
  --profile sandbox logs --tail=100 app app-sandbox vault-agent
```

After migration, production owns the Sandbox Organization and its key and
identity-configuration rows. Usage, idempotency, and dispatch reservations stay
in `aihub_sandbox`. Check the configured Organization IDs in both databases:

```sh
sandbox_org_ids="${AIHUB_SANDBOX_ORG_IDS:?AIHUB_SANDBOX_ORG_IDS is required}"
sudo -n docker exec aihub-db psql -U aihub_admin -d aihub \
  -v sandbox_org_ids="$sandbox_org_ids" <<'SQL'
SELECT id,
       (SELECT count(*) FROM api_keys WHERE organization_id = o.id) AS api_keys,
       (SELECT count(*) FROM organization_identity_configs WHERE organization_id = o.id) AS identity_configs
FROM organizations AS o
WHERE id = ANY(string_to_array(:'sandbox_org_ids', ','));
SQL

sudo -n docker exec aihub-db psql -U aihub_admin -d aihub_sandbox \
  -v sandbox_org_ids="$sandbox_org_ids" <<'SQL'
SELECT 'organizations' AS record, count(*) FROM organizations
  WHERE id = ANY(string_to_array(:'sandbox_org_ids', ','))
UNION ALL SELECT 'api_keys', count(*) FROM api_keys
  WHERE organization_id = ANY(string_to_array(:'sandbox_org_ids', ','))
UNION ALL SELECT 'identity_configs', count(*) FROM organization_identity_configs
  WHERE organization_id = ANY(string_to_array(:'sandbox_org_ids', ','))
UNION ALL SELECT 'usage_records', count(*) FROM usage_records
  WHERE organization_id = ANY(string_to_array(:'sandbox_org_ids', ','))
UNION ALL SELECT 'idempotency_records', count(*) FROM idempotency_records
  WHERE organization_id = ANY(string_to_array(:'sandbox_org_ids', ','))
UNION ALL SELECT 'dispatch_reservations', count(*) FROM sandbox_dispatch_reservations
  WHERE organization_id = ANY(string_to_array(:'sandbox_org_ids', ','));
SQL
```

Expect the control-plane counts for each configured Organization in production,
and zero Organization, key, and identity-configuration rows in Sandbox. Any
Sandbox usage, idempotency, or reservation history remains in the sandbox
database. The production backup includes the migrated control-plane records;
store it with the same restricted access as other production backups.

Use real sandbox and production keys for the final boundary checks: a sandbox
key on the production hostname and a production key on the sandbox hostname
must both be rejected. Dropping `aihub_sandbox` is the destructive test and is
only appropriate on a disposable rehearsal; the production backup above is the
rollback point, not a reason to drop the live database.

Back up the existing Postgres before releases and test restore separately.
Rotate compromised downstream credentials using the Vault runbook, then
restart the matching Agent and app so the startup snapshot is re-rendered. The
Agents hold a role ID and a durable Secret ID; rotate both per
[ADR-0171](../adr/0171-vault-runtime-login-requires-a-secret-id.md) before
restarting the Agent. Check failed runtime logins after any restart
([login visibility](vault-runtime-secrets.md#login-visibility)).
Certificates are renewed by certbot on the host, not by this stack.

## AI Speaking Production handoff

The repository-managed multipart smoke helper sends the `X-User-Identity` value
from a restricted, one-line file. The value must match the identity mode saved
for the Organization that owns the API key: a plain Declared User ID when that
Organization has no active identity configuration, or a Signed User Assertion
verified by its configured JWKS when it does. The helper does not mint a
default assertion that could belong to a different Organization. Run it from
the deployment directory after a deployment with a dedicated test Organization
and a Production-scoped key that has the `speaking` entitlement:

```sh
umask 077
printf '%s\n' 'speaking-smoke' > "$HOME/speaking-user-identity"
chmod 600 "$HOME/speaking-user-identity"
AIHUB_API_KEY_FILE=/path/to/production-scoped-api-key \
AIHUB_USER_IDENTITY_FILE="$HOME/speaking-user-identity" \
  bash ./scripts/ops/speaking/speaking-gateway-smoke.sh \
  "$HOME/aihub-speaking-contract-probe.wav"
```

CI compares the helper's request with the OpenAPI contract built from source
(`test/ops/speaking-smoke/speaking-gateway-smoke-contract.spec.ts`): method, path, request
headers, multipart fields and their requiredness in both directions, and the
audio file extension the route accepts. The contract publishes no content type
for a part, so none is compared. When
the Speaking grading request changes, change the helper, this section, and the
Integration Guide in the same pull request; CI fails if the helper falls
behind. The identity-escaping and temporary-file checks stay in
`test/ops/speaking-smoke/speaking-gateway-smoke.spec.sh`.

For an Organization with active identity verification, put a short-lived
assertion signed by that Organization in the identity file instead of the
declared ID. If using `generate-speaking-assertion.sh`, provide that
Organization's private key, issuer, published key ID, user ID, and the active
container explicitly; redirect its output directly to a mode-`600` identity
file. Expected output is `HTTP_STATUS=200`; the helper keeps both headers and
the response body out of output and removes its temporary curl files. The
request goes to `https://api.aihubproduction.com/v2/ielts/speaking/questions/grade` by
default, reaches the AI Speaking provider, and can incur provider cost. Use an
explicit `AIHUB_BASE_URL` and a matching API key and identity file for another
tier. Never send a Sandbox key to Production.

The Production handoff matrix is split by safety boundary:

- Production smoke covers a successful authenticated multipart request and the
  public validation/authentication/size boundaries (`401`, `400`, and `413`).
- The provider `401`/`4xx`/`5xx`, throttling, timeout/cancellation, and malformed
  success mappings are covered by the Speaking HTTP seam tests; do not corrupt
  live provider credentials or deliberately overload Production to manufacture
  those failures.
- The blue-green helper probes `/health` through every enabled public hostname
  from the VPS once per second while the candidate starts, after cutover, and
  during drain. It does not follow redirects or read response bodies. The helper
  then runs `scripts/ops/monitoring/probe-runtime-dependencies.cjs` inside the candidate:
  private `/ready` must report runtime and configured control-plane Postgres
  up; Redis is reported but a Redis-only failure is advisory because gateway
  requests fail open. The container must also complete a TCP connection or
  verified TLS handshake to both configured AI service hosts. These probes send
  no HTTP request to either
  provider, so they do not authenticate or exercise grading/model behavior.
  Failures identify the hostname or dependency name and a safe status/code; raw
  response bodies and configured URLs are not logged. Sandbox checks are skipped
  when `AIHUB_SANDBOX_ENABLED=false`. CD deploys through the blue-green helper.
  The direct Compose rollback below is only for a release that predates its
  successful blue-green history. Blue-green automatic rollback covers failed
  cutover gates; a later latency or error-rate regression needs operator action.

### Activate coordinated Speaking audio publication

[ADR-0198](../adr/0198-speaking-audio-publication-and-cleanup-coordinate-through-postgres.md)
coordinated reservation publication is the only Speaking upload publication path;
the pre-activation publication bridge is retired (#2383). Production and Sandbox
activated the protocol on 2026-11-27. Migration
`0118_speaking_audio_publication_activation` sets `activated_at` on every row where
it is still `NULL`, so fresh and restored databases start on the coordinated
protocol when migrations run. No manual SQL activation step is needed after this
migration is deployed. Never clear `activated_at` or drop the
`speaking_audio_publication_protocol` table, and leave rollback target selection to
the blue-green release history.

To confirm an enabled tier writes reservation keys after deploy, use a dedicated
test Organization, a tier-specific key with `speaking.grade`, and a non-customer
audio fixture to follow the
[recording upload flow](../integration-guide.md#retaining-a-speaking-recording).
Require completion to return `201` and replay to return `200` with the same asset
ID. In the matching database, verify the test asset's `speaking_audio_assets.object_key`
has the `/publication/pub_` segment. Record the verdict without logging the API key,
user assertion, or signed upload URL. This upload probe does not dispatch a grading
request.

Rolling back from the bridge-retiring release to the immediately preceding release
is safe because `activated_at` remains set and the preceding release still runs the
coordinated protocol. Rolling back to any release older than the ADR-0198 bridge
remains unsupported.

## Rollback

CD deploys with `scripts/ops/blue-green/blue-green-host.sh`. Each successful blue-green
deployment records per-tier history in
`$APP_DIR/.aihub-deploy-state/releases.tsv`. Legacy direct Compose releases
record their history in `$APP_DIR/.aihub-deploy-state/direct-releases.tsv`
(directory mode `0700`, file mode `0600`) and in the CD Actions summary. A
failed CD run may leave pending state; it is not successful history. Use the
history for the release method that deployed the running tier. `.env.production`
is configuration, not release history. Check GitHub Actions before host work:
disabling CD does not cancel a run already in progress.

### Pause CD and select the rollback target

From an authenticated GitHub CLI session, stop new CD workflow runs, then wait
for any run already deploying to finish. Disabling a workflow does not cancel a
run already in progress:

```sh
gh workflow disable cd.yml
gh run list --workflow cd.yml --status in_progress
gh workflow list --all
```

Do not change the host while a CD run is applying a release. Verify the
workflow is disabled and no run is active. Use `blue-green-host.sh status` to
read the active tier revisions. For a blue-green release, use its `releases.tsv`
history and the helper below; for a legacy direct Compose release, use
`direct-releases.tsv` and its matching Actions summary. Never infer the previous
SHA from `.env.production`.

### Customer Web compatibility before rollback

The Customer Web deploys independently. Before rolling AIHUB back to a SHA
older than the active release, identify the deployed Customer Web revision and
check its release note or pull request for the minimum AIHUB SHA it requires.
If the rollback target predates that SHA, first roll the Customer Web back to a
compatible revision or keep AIHUB on a release that serves the required route
and fields. If the deployed Customer Web revision or its minimum AIHUB SHA
cannot be established, stop the rollback and resolve that compatibility before
switching the AIHUB route. See the Customer Web contributing guide for the
release-note requirement.

GHCR was checked on 2026-10-09: the private package had 150 tagged versions,
the oldest tagged version was from 2026-09-18, and the current and preceding
commit-SHA image tags were present. This repository has no image cleanup
workflow. The rollback retention floor is two SHA tags: the current release and
its previous successful release. ADR-0064 currently retains every SHA tag; do
not add cleanup that removes this floor. #115 may set a finite depth later, but
it must preserve at least these two releases. Before rollback, verify the
chosen digest is still listed in the private package. The blue-green helper
rolls back to the image digest it recorded for that release in `releases.tsv`
(a release recorded before digests were kept verifies the retained container's
revision and immutable image ID digest, never its mutable tag, and a release
with a missing/mismatched revision or unverifiable digest is refused before
changing the deploy environment, Compose, or routing). It uses that image from the host's local cache and pulls it
only when the host no longer holds it, so a rollback to a release that ran here
needs no registry login. When the image is absent, authenticate that Docker daemon to GHCR with
an operator-managed `read:packages` credential through
`sudo -n docker login ghcr.io --username "$GHCR_USERNAME" --password-stdin`
before the rollback, and log out after it. If the image is absent and cannot be
pulled, the helper stops before it changes any slot, nginx config, or deploy
environment, and its message names the missing image. Never put the token in
`.env.production` or a command argument. The legacy direct Compose command
below checks the local cache and performs a temporary login only when the
target image is absent.

### Roll back a blue-green release

Use the helper when the tier has a successful blue-green deployment in
`releases.tsv`. It selects the previous recorded image, and refuses if the
active nginx route does not match the latest deployment record. It starts and
checks the candidate, switches only the selected tier, and confirms public
health, dependencies, readiness, and resource state before draining the old
slot. Run one tier at a time. If rollback cannot be confirmed, preserve both
slots and stop for operator repair.

After the pause step above, and the GHCR authentication step when the target
image is absent from the host, inspect status from the deployment directory:

```bash
cd "$APP_DIR"
APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status
```

The rollback command suspends the managed crontab block and waits up to 15
minutes for running jobs to drain before applying any route. If suspension or
drain fails, inspect the crontab and running jobs before retrying. Routes stay
unchanged. A rollback that finds an existing suspension leaves it in place.

Run exactly one command for the affected tier. For Production:

```bash
APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh rollback production
```

For Sandbox:

```bash
APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh rollback sandbox
```

#### Retained nginx and Compose inputs

A rollback returns the tier to the inputs its target release ran with, not to
whatever the synced templates hold now. The helper keeps these per tier under
`.aihub-deploy-state/config/<tier>/<revision>/`:

- `nginx.conf`: the live nginx policy for the tier (limits, headers, locations).
- `docker-compose.production.yml`: the Compose file in use at commit time.

Retention rules:

- A successful deploy or Sandbox bootstrap keeps both files for the release it
  commits. Before a cutover, the helper also keeps the live nginx config of the
  release being replaced, unless a record for it already exists. Such a record
  has no Compose file.
- Only the newest three revisions per tier are kept. Older records are pruned.
- No secret is kept. The Vault bundle, `.env` values, and the rendered deploy
  environment are never copied. Vault rotation and expand-only database
  behaviour are unchanged: roll back the application, not the data.

Selection:

- Manual `rollback` picks the retained inputs of the target revision before it
  changes routes. If they are missing, it stops with both slots unchanged.
- If only the nginx config is retained, or nothing is, set
  `AIHUB_ROLLBACK_UNRETAINED=true` to accept the current Compose file and the
  current nginx template for that one rollback. Use it only after reviewing both.
- A rollback that the helper starts itself after a failed deploy never falls
  back to the current templates. It needs the retained nginx config of the
  release being restored, and the deploy refuses to start without it.
- If a manual rollback fails, the helper restores the live nginx configs it
  saved before the attempt, for both tiers. After a refusal or confirmed recovery,
  it restores a schedule it suspended only if the original slots and revisions
  are unchanged and aligned, the installed wrapper passes `report` on every
  active tier, and the suspended crontab is unchanged. Unconfirmed recovery or
  a failed check leaves jobs suspended. Check `AIHUBHostJobsSuspended` and the
  rollback output before retrying CD.

After rolling back one tier:

- If the tiers run different revisions, the suspension metric shows
  `reason="mixed_revisions"` and the wrapper refuses dispatch. A changed release
  needs a verified CD rollout before jobs resume, even when only Production is
  enabled. To roll the lagging tier forward, re-run the
  CD run of the revision the other tier already runs. It skips the cutover of the
  tier that is current, runs `blue-green-host.sh resume production` to reopen the
  caller-IP gate, deploys the lagging tier, and reinstalls the host jobs. If that
  run fails and the message says the gate is unresolved, re-run it again; if the
  host jobs stay suspended with a pending rollout, finish recovery before
  retrying CD. Deploying a new revision also works, and deploys both tiers.
- CD refuses to replace a revision that its CI run did not test against. CI reads
  both active revisions from the host when it runs, so a new revision whose CI
  started before the rollback can be refused, even if it is already waiting for
  approval. Release a revision whose CI started after the rollback instead.

### Legacy direct Compose rollback

Use this only when the running release has no successful blue-green history.
Use the exact 40-character target SHA selected above and the image digest CI
published for it (`image-digest` artifact of that CI run, or the digest in
`releases.tsv`). This updates both enabled
tiers to the same image, matching the legacy direct-Compose behavior. It leaves
the expand-only schema in place and never deletes the database volume or runs a
down-migration. In the same Bash session, record
`recovery_started=$(date +%s)` immediately before changing `AIHUB_IMAGE`; once
all health and authenticated probes pass, calculate
`recovery_seconds=$(($(date +%s) - recovery_started))` and save it in the
incident notes. This full-tier command is for an incident; use the Sandbox-only
procedure below for a rehearsal so Production keeps serving its current
container.

```bash
set -euo pipefail
# Use the deployment directory configured as VPS_APP_DIR.
: "${APP_DIR:?set APP_DIR to VPS_APP_DIR}"
cd "$APP_DIR"
rollback_sha='PASTE_40_CHARACTER_SHA_HERE'
rollback_digest='PASTE_SHA256_DIGEST_HERE'
[[ "$rollback_sha" =~ ^[a-f0-9]{40}$ ]]
[[ "$rollback_digest" =~ ^sha256:[a-f0-9]{64}$ ]]
rollback_image="ghcr.io/aihub-ecosystem/aihub-be@$rollback_digest"
if ! sudo -n docker image inspect "$rollback_image" >/dev/null 2>&1; then
  read -r -p 'GHCR username: ' GHCR_USERNAME
  read -r -s -p 'GHCR read:packages token: ' GHCR_READ_TOKEN
  printf '\n'
  if ! printf '%s' "$GHCR_READ_TOKEN" | sudo -n docker login ghcr.io \
    --username "$GHCR_USERNAME" --password-stdin; then
    unset GHCR_READ_TOKEN
    exit 1
  fi
  pull_status=0
  sudo -n docker pull "$rollback_image" || pull_status=$?
  sudo -n docker logout ghcr.io >/dev/null 2>&1 || true
  unset GHCR_READ_TOKEN
  test "$pull_status" -eq 0
fi
env_tmp="$(mktemp .env.production.rollback.XXXXXX)"
awk '!/^AIHUB_IMAGE=/' .env.production >"$env_tmp"
printf 'AIHUB_IMAGE=%s\n' "$rollback_image" >>"$env_tmp"
chmod 600 "$env_tmp"
mv "$env_tmp" .env.production
compose=(sudo -n docker compose --env-file .env.production -f docker-compose.production.yml)
services=(app)
if grep -qx 'AIHUB_SANDBOX_ENABLED=true' .env.production; then
  compose+=(--profile sandbox)
  services+=(app-sandbox)
fi
"${compose[@]}" up -d --no-deps --no-build "${services[@]}"

for service in "${services[@]}"; do
  container_id="$("${compose[@]}" ps -q "$service")"
  health=starting
  for attempt in $(seq 1 45); do
    health="$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$container_id")"
    [ "$health" = healthy ] && break
    [ "$health" != unhealthy ] || break
    sleep 2
  done
  test "$health" = healthy
  revision="$(sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container_id")"
  test "$revision" = "$rollback_sha"
  sudo -n docker exec "$container_id" node scripts/ops/monitoring/probe-runtime-dependencies.cjs
done

AIHUB_PRODUCTION_HOST="$(sed -n 's/^AIHUB_PRODUCTION_HOST=//p' .env.production | tail -n 1)"
AIHUB_SANDBOX_HOST="$(sed -n 's/^AIHUB_SANDBOX_HOST=//p' .env.production | tail -n 1)"
curl --fail --silent --show-error "https://$AIHUB_PRODUCTION_HOST/health" >/dev/null
if grep -qx 'AIHUB_SANDBOX_ENABLED=true' .env.production; then
  curl --fail --silent --show-error "https://$AIHUB_SANDBOX_HOST/health" >/dev/null
fi
```

Wait for every selected service's container health to become `healthy`; verify
the container revision label equals `rollback_sha`, and check the public
`/health` on every enabled hostname. Provision temporary, least-scope API keys
separately for Production and Sandbox with `key:create` from
[`sandbox-provisioning.md`](sandbox-provisioning.md), setting `--envs` to only
the intended tier and recording the issuance under the operator's AIHUB
username. Store each raw key in a mode-`600` file outside the repository. Set
`AIHUB_PRODUCTION_API_KEY_FILE` and, when Sandbox is enabled,
`AIHUB_SANDBOX_API_KEY_FILE` to those separate paths. Never send a Sandbox key
to Production or reuse a Production key on Sandbox.

Use an active Sandbox Organization on the Sandbox allowlist with an active
identity configuration for the Sandbox key. Use an active Production test
Organization with the `speaking` entitlement and no active identity
configuration for the Production key. The Sandbox probe mints a short-lived
credential, so discard the body and print only the HTTP status. The Production
probe sends an empty JSON object to the Speaking JSON route; its request schema
rejects the body with `400` after API key and User Identity authentication but
before downstream dispatch. It proves Production authentication without
calling the AI provider. It still updates the API key's `last_used_at` and
consumes one rate-limit slot.

```bash
probe_auth() {
  (
    set -euo pipefail
    local host="$1" key_file="$2" path="$3" expected="$4" json="$5" identity="${6:-}" dir config body status
    test -r "$key_file"
    dir="$(mktemp -d)"
    chmod 700 "$dir"
    config="$dir/curl.conf"
    body="$dir/body.json"
    trap 'rm -f "$config" "$body"; rmdir "$dir"' EXIT
    printf '%s\n' "$json" >"$body"
    chmod 600 "$body"
    {
      printf 'url = "https://%s%s"\n' "$host" "$path"
      printf 'request = "POST"\n'
      printf 'header = "X-API-Key: %s"\n' "$(cat "$key_file")"
      printf 'header = "Content-Type: application/json"\n'
      if [ -n "$identity" ]; then
        printf 'header = "X-User-Identity: %s"\n' "$identity"
      fi
      printf 'data-binary = "@%s"\n' "$body"
    } >"$config"
    chmod 600 "$config"
    status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' --config "$config")"
    printf '%s %s\n' "$host" "$status"
    test "$status" = "$expected"
  )
}

: "${AIHUB_PRODUCTION_API_KEY_FILE:?set to the Production-scoped API key file}"
probe_auth "$AIHUB_PRODUCTION_HOST" "$AIHUB_PRODUCTION_API_KEY_FILE" \
  /v2/ielts/speaking/parts/grade 400 '{}' rollback-probe
AIHUB_SANDBOX_HOST="$(sed -n 's/^AIHUB_SANDBOX_HOST=//p' .env.production | tail -n 1)"
AIHUB_SANDBOX_ENABLED="$(sed -n 's/^AIHUB_SANDBOX_ENABLED=//p' .env.production | tail -n 1)"
if [ "$AIHUB_SANDBOX_ENABLED" = true ]; then
  test -n "$AIHUB_SANDBOX_HOST"
  : "${AIHUB_SANDBOX_API_KEY_FILE:?set to the Sandbox-scoped API key file}"
  probe_auth "$AIHUB_SANDBOX_HOST" "$AIHUB_SANDBOX_API_KEY_FILE" \
    /v1/sandbox/assertions 200 '{"user_id":"rollback-probe"}'
fi
```

Use a dedicated test Organization for each key; the Production test
Organization must have no active identity configuration so `rollback-probe` is
accepted as a Declared User ID. Do not use a customer key or the successful
Speaking grading smoke for this rollback check. Revoke both temporary keys and
remove their files after the rehearsal. If either probe does not return its
expected status, keep CD disabled and treat rollback as unconfirmed.
The `/metrics` scrape also exposes unknown queued rows in the fixed
`aihub_email_outbox_queued{kind="unknown"}` series and their oldest age; raw
stored values are never metric labels.

### Legacy Sandbox-only direct-Compose rehearsal rollback

Use this variant only after CD is disabled, no deploy run is active, Sandbox
is enabled, and the rollback image passed the registry/cache checks above. It
changes the shared desired `AIHUB_IMAGE` in `.env.production`, but recreates
only `app-sandbox`; the running Production container must keep the same ID and
revision throughout. Run it in the same Bash session as
`probe_auth` above so the recovery timer includes the Production and Sandbox
auth probes. Only rehearse after a normal later release has written a new
stored value in Sandbox. Confirm that
value exists using release-specific evidence without printing payloads or
secrets; do not seed the database manually to simulate a writer release.

```bash
set -euo pipefail
: "${APP_DIR:?set APP_DIR to VPS_APP_DIR}"
: "${AIHUB_PRODUCTION_API_KEY_FILE:?set to the Production-scoped API key file}"
: "${AIHUB_SANDBOX_API_KEY_FILE:?set to the Sandbox-scoped API key file}"
cd "$APP_DIR"
test "$(sed -n 's/^AIHUB_SANDBOX_ENABLED=//p' .env.production | tail -n 1)" = true
rollback_sha='PASTE_40_CHARACTER_SHA_HERE'
rollback_digest='PASTE_SHA256_DIGEST_HERE'
[[ "$rollback_sha" =~ ^[a-f0-9]{40}$ ]]
[[ "$rollback_digest" =~ ^sha256:[a-f0-9]{64}$ ]]
rollback_image="ghcr.io/aihub-ecosystem/aihub-be@$rollback_digest"
sudo -n docker image inspect "$rollback_image" >/dev/null
production_compose=(sudo -n docker compose --env-file .env.production -f docker-compose.production.yml)
sandbox_compose=(sudo -n docker compose --profile sandbox --env-file .env.production -f docker-compose.production.yml)
production_id_before="$("${production_compose[@]}" ps -q app)"
test -n "$production_id_before"
production_sha_before="$(sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$production_id_before")"
sandbox_id_before="$("${sandbox_compose[@]}" ps -q app-sandbox)"
test -n "$sandbox_id_before"
sandbox_sha_before="$(sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$sandbox_id_before")"
printf 'sandbox_before_sha=%s production_before_sha=%s\n' "$sandbox_sha_before" "$production_sha_before"
recovery_started="$(date +%s)"
env_tmp="$(mktemp .env.production.rollback.XXXXXX)"
trap 'rm -f "$env_tmp"' EXIT
awk '!/^AIHUB_IMAGE=/' .env.production >"$env_tmp"
printf 'AIHUB_IMAGE=%s\n' "$rollback_image" >>"$env_tmp"
chmod 600 "$env_tmp"
mv "$env_tmp" .env.production
trap - EXIT
"${sandbox_compose[@]}" up -d --no-deps --no-build app-sandbox
sandbox_id="$("${sandbox_compose[@]}" ps -q app-sandbox)"
health=starting
for attempt in $(seq 1 45); do
  health="$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$sandbox_id")"
  [ "$health" = healthy ] && break
  [ "$health" != unhealthy ] || break
  sleep 2
done
test "$health" = healthy
sandbox_sha="$(sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$sandbox_id")"
test "$sandbox_sha" = "$rollback_sha"
sudo -n docker exec "$sandbox_id" node scripts/ops/monitoring/probe-runtime-dependencies.cjs
production_id_after="$("${production_compose[@]}" ps -q app)"
test "$production_id_after" = "$production_id_before"
production_sha_after="$(sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$production_id_after")"
test "$production_sha_after" = "$production_sha_before"
AIHUB_PRODUCTION_HOST="$(sed -n 's/^AIHUB_PRODUCTION_HOST=//p' .env.production | tail -n 1)"
AIHUB_SANDBOX_HOST="$(sed -n 's/^AIHUB_SANDBOX_HOST=//p' .env.production | tail -n 1)"
curl --fail --silent --show-error "https://$AIHUB_PRODUCTION_HOST/health" >/dev/null
curl --fail --silent --show-error "https://$AIHUB_SANDBOX_HOST/health" >/dev/null
probe_auth "$AIHUB_PRODUCTION_HOST" "$AIHUB_PRODUCTION_API_KEY_FILE" \
  /v2/ielts/speaking/parts/grade 400 '{}' rollback-probe
probe_auth "$AIHUB_SANDBOX_HOST" "$AIHUB_SANDBOX_API_KEY_FILE" \
  /v1/sandbox/assertions 200 '{"user_id":"rollback-probe"}'
recovery_seconds="$(($(date +%s) - recovery_started))"
printf 'sandbox_sha=%s production_sha=%s recovery_seconds=%s\n' \
  "$sandbox_sha" "$production_sha_after" "$recovery_seconds"
```

If any command fails, keep CD disabled and do not mark the rehearsal successful.
Record the Sandbox SHA before rollback and the restored SHA in the table below.
Confirm the unknown-value metric and that valid outbox rows continue through the
normal monitoring/dispatch checks without exposing the stored value. After
recording the result, use the fix-forward release procedure in **Resume CD**;
enabling the workflow alone does not replay a missed deploy.
This Sandbox rehearsal does not substitute for the Production authenticated
request described above.

### Resume CD

Keep CD disabled until the release cause is fixed and the rollback target has
passed the health and authenticated probes. Confirm no CD run is active, then
enable the workflow:

```sh
gh run list --workflow cd.yml --status in_progress
gh workflow enable cd.yml
gh workflow list --all
```

If `main` advanced while CD was paused, do not assume enabling replays a missed
`workflow_run` event. Verify the latest successful CI run for `main`, then
explicitly rerun that run only after the fix-forward release is ready to deploy.
Follow the CD run through the public probes and the release-history summary.

### Rollback triggers and contract migrations

Start rollback when any release gate fails after deployment: a service does
not report a healthy container health check within the helper's 120 attempts
(`wait_service_ready` in `scripts/ops/blue-green/blue-green-host.sh`, one second apart),
an enabled hostname has a failed
`/health` probe during the CD probe window, `/ready` reports Postgres or Redis
down, a deployed container OOMs or its restart count increases, or the
authenticated smoke does not return `200`. Also roll back a reproducible
customer-facing regression when evidence ties it to the release. A downstream
provider outage by itself is not evidence that the app image caused the failure;
confirm provider-independent health and authentication first. If rollback does
not restore those checks, keep CD paused and repair forward.

Ordinary migrations remain expand-only, and #484 adds the two-release rule for
new persisted values plus additive configuration and Vault keys. Before any
approved contract migration, attach a reviewed migration-specific rollback
plan to the release. It must name the tested reverse migration or forward-fix
path, the write/traffic pause, and the database backup to preserve. During a
rollback, pause CD, stop writes as the plan requires, run only that reviewed and
rehearsed migration step, then start the previous image and repeat all probes.
If no safe reverse path was approved, do not run an improvised down-migration or
restore a backup over newer writes; fix forward instead. For strict Vault
bundle changes such as the Web Session key, restore the previous compatible
templates and Agent render before restarting the old image; follow the
[coordinated secret cutover](#release-order-when-a-rollout-adds-a-runtime-secret).

### Stored-value and Vault-key rollback rehearsal

The two-release rule is rehearsed by the CI N-1 gate on every release, against
the real previous image, not once by hand. A hand rehearsal on Sandbox cannot
queue a row of an unknown kind, because `email_delivery_requests_kind_check`
bounds the kinds the table accepts; only a throwaway database can drop it.

- **Unknown outbox row:** the gate queues a row of a kind no release knows, older
  than the candidate's own rows, then starts the previous image. The previous
  image must leave the row queued, unattempted and with its payload, and must
  still dispatch the rows beside it.
- **Added Vault document key:** the gate boots the previous image against a
  document with one added fixture key and records whether it refuses or
  tolerates the key. It scans the output for the fixture value, restores the
  previous document, and requires the previous image ready again.
- The gate summary names the candidate SHA and the previous image SHA with its
  digest for both probes. A failed probe holds the release.

### Legacy direct-Compose rehearsal record

Run one rehearsal against enabled Sandbox during a quiet window. Record UTC
date, the deployed SHA, rollback target SHA, the commands/probes used, and the
elapsed time from starting rollback until health and authenticated probes pass.
Keep Production serving throughout. This procedure records a legacy direct
Compose rehearsal; it does not exercise blue-green rollback, which is covered
by the automated rehearsal recorded in #224.

| Date (UTC) | Sandbox SHA before                       | SHA restored                             | Steps and probe results                                                                                                                                                                                                                                                                                                                                                                                                                | Recovery time                                           |
| ---------- | ---------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 2026-10-10 | 00d97c5dd44cc43dcc465ecf8889b7742ff9f22a | f17a570c9381584ecad88ee8604936added3c781 | Sandbox-only rollback; Production container ID and revision stayed unchanged; health/readiness and runtime dependencies passed; Production auth 400, Sandbox auth 200; N-1 unknown-kind metric=1 while password-reset row reached provider_accepted. Fixed forward to 00d97c5; MFA login 200 and unknown-kind metric returned to 0. Fixture setup intentionally held Sandbox stopped for about 6m46 before the rollback timer started. | 9s from changing the image through authenticated probes |

## Blue-green rollout and rollback (#224)

For the Auth IPv6 caller-group change in #2069, follow
[ADR-0203](../adr/0203-authentication-caller-budgets-group-ipv6-prefixes.md).
Old in-flight requests can use whole-address counters while the new slot uses
/64 counters. Record the served release and completed drain of every old
Auth-serving slot before claiming full protection. Changed key representations
receive a one-time fresh allowance; leave old counters to expire naturally
(up to 24 hours) and do not flush unrelated protection state. Automatic and
manual rollback remain available, but restoring code without grouping reopens
the defect and invalidates that protection claim. BFF IPv6 owner confirmation
is separate issue-closure evidence, not a new deployment gate.

The accepted design in
[ADR-0085](../adr/0085-per-tier-blue-green-cutover.md) is implemented by the CD
workflow and host helper. Issue #224 records the controlled Sandbox
post-cutover failure rehearsal and verified automatic rollback. The helper's
automatic rollback covers its cutover health, dependency, readiness, and
resource gates; it does not react to later SLO regressions. Use the manual
helper procedure above for a later regression. Issue #483 tracks the staging
decision and the release observation and rollback policy.

Deploy Production, then Sandbox, one tier at a time. Keep the current tier
serving while one candidate starts from the immutable CI SHA. Require private
`/ready`, switch only that tier's AIHUB nginx upstream through the fixed helper
in [ADR-0079](../adr/0079-managed-nginx-configuration-on-shared-vps.md), and
run #113's public-edge and in-container dependency smoke against the candidate.
Reject a candidate if its OOM state is set or its restart count increases during
startup or smoke; this triggers rollback while the old service is still
available. Confirm rollback with the same dependency smoke on the restored
service. Retain the old service until smoke passes, then wait for Compose's
stop grace (630 seconds). The budget follows the largest request timeout T: T
for HTTP drain, T + 15 seconds for background work (idempotent requests and the
email outbox pass in flight, see [email outbox](email-outbox.md#shutdown-833)),
and 5 seconds for telemetry export, with 10 seconds of margin; the 300-second
Speaking `/v2` timeout gives 630 seconds. This drain
relies on the background-work shutdown behavior and lifecycle coverage completed
in #284. The validated upstream is the active-slot source of truth; the immutable image SHA and helper history identify the
release. `.env.production` is not the last-good release record.

Before each deploy, the helper reconciles `AIHUB_SANDBOX_ENABLED` with the
managed Sandbox route. Disabling Sandbox removes and validates the route before
stopping both Sandbox slots, then confirms only Production remains. Enabling it
without a route first confirms Sandbox containers are absent; after the
Production cutover, it starts Sandbox, checks private readiness and dependencies,
adds the route, and checks the public health window. The initial Sandbox release
is recorded as `disabled -> slot A`, so manual rollback can remove the route and
stop Sandbox without looking for a nonexistent previous image.

Timestamped public `/health` results are appended to
`.aihub-deploy-state/edge-probes.tsv`. Labeled resource snapshots in
`.aihub-deploy-state/resources-*.log` include host CPU and memory, Docker CPU
and memory for running containers, and state, OOM flag, and restart count for
AIHUB containers. The helper also saves the inactive slot's last 20 MB of logs
before Compose replaces that container.

Allow at most three AIHUB application containers total, reusing the single
candidate for Sandbox after Production is verified and drained. Roll back only
the tier whose smoke failed. A rollback is confirmed only when nginx validation
and reload succeed and public health plus smoke pass on that tier's hostname.
If confirmation fails, preserve both slots, fail CD, stop subsequent deploys,
and require operator repair through #289. Do not touch other nginx sites or
ports 80/443.

The controlled post-cutover smoke-failure rehearsal and automatic rollback
evidence are recorded in #224. During each rollout, probe every enabled public
hostname's `/health` every second; require no failed probes and no OOM, and
record host/container CPU, memory, and OOM events. The live host has two vCPUs
and shared workloads, so review CPU limits against measured headroom when
capacity or workload changes (#327). A running deployment is not cancelled;
the latest pending release wins.

The automatic rollback window ends after cutover, smoke, drain, and the short
final health check. It does not roll back a later error-rate or latency
regression. Until the live monitoring work in #237, the SLO definitions in
#292, and the alert catalog and delivery work in #412 are complete, an operator
must detect the regression and use the manual helper rollback above. #240's
response counter is implemented. #483 records the decision about the observation
window and rollback policy.

Do not document a new optional Public API request field for customer use until
the release that introduced it has passed this automatic rollback window and
both that release and its normal rollback target accept the field. The normal
rollback target is the immediately preceding successful release. If an older
image must be used, first follow a reviewed, migration-specific plan that keeps
clients from sending fields that image does not support.

The host helper supports `status`, `rollback production`, `rollback sandbox`,
and `rehearse sandbox`. `status` reports `caller_ip_gate=<tier>` if an external
caller-IP proof still needs resolution. The CD workflow uses `public-host`,
`sandbox-enabled`, `finalize`, and `recover-gate` to sequence the per-tier
checks; do not clear an unresolved gate by editing its state file. The rehearsal
command deliberately injects a failed post-cutover smoke and succeeds only
when Sandbox is restored and verified; it does not cut over Production. Use the
image digest CI published for `AIHUB_IMAGE` when running it manually. A manual
Production deploy also requires the separately published `AIHUB_SIGNER_IMAGE`
digest. The CD Actions summary reports the active SHA for each enabled tier
after both successful and failed deploy attempts.

After syncing the reviewed helper to the VPS and logging Docker into GHCR, run
the Sandbox rehearsal from the deployment directory:

```bash
cd "$APP_DIR"
APP_DIR="$PWD" AIHUB_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_64_CHAR_CI_DIGEST \
  AIHUB_SIGNER_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_SIGNER_DIGEST \
  ./scripts/ops/blue-green/blue-green-host.sh rehearse sandbox
APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status
```

Only use `rollback <tier>` after that tier has a successful blue-green deploy
record in `releases.tsv`; the direct-Compose history above is not input to this
helper.

### Vault preflight before rollback (#2299)

Manual rollback, post-cutover automatic recovery, and rollback rehearsal use
the same Vault preflight before changing rollback inputs, starting a retained
slot, or changing nginx routing. Production requires `vault-agent`; Sandbox
also requires `vault-agent-sandbox`. Recovery to disabled Sandbox after its
first cutover uses the same checks. Pre-routing candidate cleanup is not a
rollback and still stops a rejected candidate.

Each required Agent must be running, have nonempty `runtime-secrets.json`,
`auth-mfa-secrets.json`, `connection-secrets.json`, and `email-wal-secrets.json`
snapshots, answer its local metrics endpoint, and have a successful
authentication or token-renewal message in the last hour of readable Agent
logs. These are the existing Agent checks, not a new direct Vault health probe
or a replacement for the application's typed secret validation at startup.

A failed check stops rollback even when the old slot is already running and
its snapshot files remain readable: there is no stale-secret bypass. Existing
application processes continue using their validated startup snapshots through
a temporary Vault outage ([ADR-0013](../adr/0013-vault-runtime-secret-management.md));
refusing rollback does not stop either slot. Restore Agent availability and
authentication evidence before retrying. This policy deliberately favors
preserving the current route and both slot states over attempting an
unverified recovery during a Vault outage.

Preflight refusal preserves the image selection, deployment inputs, release
history, pending recovery state, and caller-IP gate. A final health-window
failure cannot clear that gate when its rollback failed. Inspect the failed
attempt in `rollback-attempts.tsv` and the bounded failure category in stderr;
the helper does not print Agent logs, secret file contents, or raw command
errors. Do not delete recovery state or treat a refusal as a confirmed rollback.

### Rollback timing and rehearsal evidence (#1857)

The helper appends operator-only events to
`.aihub-deploy-state/rollback-attempts.tsv` (mode `0600`, inside the existing
`0700` state directory). It leaves the eight-column `releases.tsv` format
unchanged. No rollback means no rollback event; an ordinary successful deploy
does not prove that recovery was rehearsed.

Each attempt has a `started` row and, when the process can finish recording, a
`success` or `failed` row with the same attempt ID. The ten tab-separated columns
have no header:

| Column | Value                                                                                           |
| ------ | ----------------------------------------------------------------------------------------------- |
| 1      | Attempt ID (UTC start, process ID, process-local sequence)                                      |
| 2      | Started at, UTC                                                                                 |
| 3      | Finished at, UTC; `-` on the starting row                                                       |
| 4      | Elapsed whole seconds; `-` on the starting row                                                  |
| 5      | Mode: `automatic`, `manual`, or `rehearsal`                                                     |
| 6      | Tier: `production` or `sandbox`                                                                 |
| 7      | Source revision: 40-character SHA, `disabled`, or `unknown`                                     |
| 8      | Target revision: 40-character SHA, `disabled`, or `unknown`                                     |
| 9      | Result: `started`, `success`, or `failed`                                                       |
| 10     | Exit status: `-` on start, `0` on confirmed recovery, otherwise the failure status (at least 1) |

Timing uses the Bash elapsed-seconds counter. An automatic attempt starts when
the helper enters recovery, not at the beginning of candidate deployment. A
manual attempt starts inside `rollback`, after the deploy lock and managed
host-job suspension/drain; it includes image preparation, routing, verification,
and the old-slot drain. `manual` identifies an explicit `rollback <tier>` command,
including one invoked by CD after its external caller-IP check fails;
`automatic` identifies recovery entered inside the deploy helper. Confirmation uses the existing health, readiness,
dependency, identity, and resource checks applicable to that rollback path.
Guarded rate-format rollback includes its maintenance wait. A rollback to a
disabled Sandbox instead verifies withdrawal, remaining Production health, and
Sandbox shutdown. Automatic recovery after a failed first Sandbox cutover also
records the candidate-to-`disabled` attempt and checks remaining Production
health after withdrawing the route and stopping its candidate, before clearing
pending state. A rejected
candidate that never acquired a public route is cleanup, not a rollback attempt.
The earlier legacy 9-second rehearsal is a historical,
different measurement, not a baseline for this timer.

Revisions can be `unknown` on the start row because preparation has not yet read
the release history or container metadata. The completion row records resolved
revisions when available. Only bounded revision metadata is written: never
credentials, request bodies, downstream responses, or environment values.

An unresolved attempt is finalized as failed on process exit, including `INT`
(130) and `TERM` (143). If a caller caught the error and exits zero, the unresolved
attempt still records failure status 1. A new attempt first finalizes a previous
unconfirmed one as failed. `SIGKILL` or host loss can leave only a starting row;
that is incomplete evidence, never successful recovery. Evidence-write failures
emit a warning without blocking recovery or changing its exit status. A missing
completion row or a recording warning requires operator investigation; do not
claim a measured recovery from it.

After an authorized attempt, inspect the protected file from `APP_DIR`:

```bash
tail -n 10 .aihub-deploy-state/rollback-attempts.tsv
awk -F '\t' '$9 == "success" || $9 == "failed" { print $2, $5, $6, $7, "->", $8, $9, $4 "s", "exit=" $10 }' \
  .aihub-deploy-state/rollback-attempts.tsv
```

Attach the matching start/completion rows, release SHAs, public/dependency probe
results, and CI/CD run links to the issue or incident. A successful automatic
rollback can coexist with a failed deployment: the recovery result is separate
from the deploy result. The helper does not add a duration threshold or change
the rollback triggers.

CI's `shell-specs` job runs
`test/ops/blue-green/blue-green-rollback-rehearsal.spec.sh`. It drives the real
cutover/recovery functions with stubbed host boundaries and checks confirmed
rehearsal, automatic recovery, failed restored health/dependencies, interruption,
elapsed-time recording, evidence-write failure, and recovery to disabled Sandbox
(manual and automatic bootstrap failure). Existing image, readiness,
configuration-retention, practice-block, and rate-format suites cover their
respective rollback boundaries. These are regression checks, not a live Docker
or staging rehearsal. CI never invokes `rehearse sandbox` on a customer-facing
host.

For a live rehearsal, obtain separate maintenance authorization, pause CD and
verify no deployment is active as described above, then use the existing
`rehearse sandbox` command during an approved quiet window. Sandbox is
customer-facing and the command really changes its upstream. Verify Production
stayed on the same revision, Sandbox returned to its previous revision, all
required probes passed, and the matching completion event is `success` before
resuming CD. An unconfirmed rollback retains both slots and pending state for
operator repair; do not delete state to make the rehearsal appear successful.
The rehearsal refuses a rate-counter format transition before creating pending
state: that path needs the reviewed maintenance procedure, not an ordinary
blue-green rehearsal that could otherwise skip the injected rollback.

Issue #1857 acceptance mapping:

- The existing Sandbox rehearsal command, rollback validation, and playbook are
  reused; CI now exercises the failure/recovery path and timed evidence.
- Automatic, manual, and rehearsal attempts produce structured timing/results;
  new host evidence is still required after shipping this helper.
- A separate staging environment and a pre-Production rehearsal gate remain
  dependent on #483. Production still deploys before Sandbox; customer-facing
  Sandbox is not isolated staging. Do not mark that original staging criterion
  complete or close #1857 based only on these local checks.

### Rate-counter format maintenance (#2243, #2419)

[ADR-0228](../adr/0228-gateway-rate-window-clock-and-format-cutover.md) changes
Gateway rate counters from legacy per-window strings to stable hashes. Runtime
images declare `io.aihub.rate-counter-format`: format 1 is the unlabelled legacy
counter, format 2 is the stable API-key hash, and format 3 is the stable
Organization hash accepted by ADR-0255. The Sandbox 5-RPM key ceiling keeps its
separate API-key bucket. Unknown labels are refused. Ordinary blue-green
deployment and manual rollback refuse a format change unless the operator
explicitly selects the maintenance procedure. Same-format releases keep the
ordinary blue-green path.

The format 2-to-3 transition does not merge old API-key counts: different keys
have different window offsets, so their counts cannot be reconstructed as one
Organization window. The gated 120-second Redis-time wait lets every outgoing
counter expire before the new Organization bucket starts. Reopening therefore
starts a fresh Organization window once; no manual Redis deletion or flush is
part of the migration.

After release authorization, sync both `blue-green-host.sh` and its sourced
`rate-counter-cutover.sh`, together with the reviewed deployment inputs. From the
deployment directory, use the immutable digest CI verified:

```bash
APP_DIR="$PWD" AIHUB_RATE_FORMAT_MAINTENANCE=true \
  AIHUB_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_64_CHAR_CI_DIGEST \
  AIHUB_SIGNER_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:REPLACE_WITH_SIGNER_DIGEST \
  ./scripts/ops/blue-green/blue-green-host.sh deploy production

# A cross-format rollback uses the same maintenance boundary.
APP_DIR="$PWD" AIHUB_RATE_FORMAT_MAINTENANCE=true \
  ./scripts/ops/blue-green/blue-green-host.sh rollback production
```

Repeat for Sandbox when enabled. Existing caller-IP release gates still apply;
complete the established external proof/finalization between tier releases.
Automated CD does not set the maintenance flag and therefore cannot perform an
unguarded format transition.

The helper first installs and verifies an nginx gate for every business route of
the affected tier, including Bearer routes. Responses carry retryable `503`,
`Retry-After: 120`, and `X-AIHUB-Rate-Maintenance: true`. `/health` remains public;
readiness remains on the private application port/socket (`/ready` stays hidden
at the public edge). The other tier retains its live policy, with one addition:
Sandbox maintenance also gates Sandbox keys on the Production hostname, and is
verified there, while Production maintenance stops Sandbox-key traffic on that
hostname too ([details](container-watchdog.md#sandbox-keys-on-the-production-hostname)).
Both affected-tier
slots stop with the existing 630-second graceful drain budget. A forced kill,
nonzero exit, unknown state, or unexpected application container prevents
reopening. The deployment inventory is the two Compose slots per tier; do not
run unmanaged writers against either tier's Redis.

After confirming both outgoing slots stopped, the helper boots the candidate
privately and waits **at least 120 seconds measured using that tier's Redis
TIME**. Redis failure or observed backward time aborts the transition. It checks
the candidate format, readiness, dependencies, and maintained edge before
reopening through the candidate alone. This minimum wait excludes drain and
candidate startup time. It never flushes Redis or clears quota/retry state.

On failure, keep `.aihub-deploy-state/rate-maintenance-<tier>` and `pending.tsv`.
`status` reports the maintenance tier. Do not clear either marker just to retry
CD, restart an outgoing writer, or use the ordinary automatic rollback path.
Inspect the live nginx gate, both container states and image digests, retained
inputs, pending row, and release history. If reopening itself failed, verify the
gate on the public edge before proceeding. Repair an uncertain nginx reload
while keeping business traffic closed. An interrupted transition requires an
operator-reviewed recovery: select the intended digest and configuration,
reconcile the pending/history records, then repeat the entire guarded sequence,
including stopping all writers and a fresh Redis-measured wait. There is no
automatic shortcut for an uncertain transition. Legacy rollback restores the
application-clock limitation; Redis clock steps and lost/evicted counters are
outside the aggregate allowance guarantee.

Local evidence comes from the two-process real-Redis adapter proof, existing
HTTP/fault lanes, and deploy/rollback boundary scenarios. Run
`RATE_FORMAT_REQUIRE_RUNTIME=1 bash test/ops/blue-green/blue-green-rate-format.spec.sh` for
the real nginx HTTP gate proof (requires Docker and `nginx:1.28.3-alpine`). These
checks do not constitute production rollout evidence.

## GitHub Actions CD

The `CI` workflow publishes the image it booted to GHCR under the commit SHA.
After a successful CI run for a push to `main`, CD checks the registry still
holds the digest CI published and the SHA is still the tip of `main`, then
syncs the helper and deployment files and deploys over SSH. CD hands the host
`AIHUB_IMAGE=ghcr.io/aihub-ecosystem/aihub-be@sha256:<digest>`, never the tag,
so a tag overwritten after the check cannot change what runs. The helper
records that digest per release in `releases.tsv` and rolls back by it. CD migrates once, then gates each enabled tier: it cuts over Production,
checks caller-IP resolution, and only then cuts over Sandbox. For each proof,
the Actions runner requests the read-only `/docs` route on the public hostname
(`scripts/ci/deploy/request-public-docs.sh`). If it gets no valid answer, because
the provider blocks some runner addresses, the host requests the same public
hostname and must get the same `401`. CD captures `X-Request-Id` and asks the
host to compare the matching application completion event with the AIHUB nginx
access record. The check waits up to ten
seconds for both records and prints only pass/fail. It requires
`client_ip_source=nginx` and equal application/nginx `client_ip` values. A
missing record or mismatch fails the gate and rolls back only that tier; a
passing Production release stays active if Sandbox later fails. The ordinary
`/health` smoke remains separate because health probes do not create completion
events. The host helper records `caller_ip_gate=<tier>` while a tier awaits the
external proof, and blocks another deploy until proof or rollback resolves it.
CD uses the
`production` GitHub Environment; its `main` branch allowlist is not a human
review gate, and #300 tracks the separate branch and review protections. Check
the workflow's current state before operating; this runbook does not assert
that it is enabled at every future point. The VPS must already be prepared
using this runbook, with the Compose files and `.env.production` in the app
directory. The deploy user must be allowed to run Docker non-interactively,
either directly or via passwordless `sudo -n docker`.

CD requires the `production` GitHub Environment to be configured with these
secrets:

- `VPS_HOST`
- `VPS_USER`
- `VPS_SSH_PORT` (optional; defaults to `22`)
- `VPS_APP_DIR`
- `VPS_SSH_PRIVATE_KEY`
- `VPS_SSH_KNOWN_HOSTS` (the trusted host-key line for the VPS)
- `VPS_TUNNEL_HOSTNAME`, `VPS_TUNNEL_CLIENT_ID`, `VPS_TUNNEL_CLIENT_SECRET`
  (optional; without them SSH is direct, see below)
- `GHCR_USERNAME`
- `GHCR_READ_TOKEN` (a token with `read:packages` and nothing else; CD uses it
  to read the registry digest and to log the host in for the pull)
- `GHCR_PULL_TOKEN` (write-capable: `read:packages` and `write:packages`; only
  the main-only CI image publisher uses it, to push. The name is historical.
  CD and the host never receive it)

#### SSH through the Cloudflare Tunnel

The hosting provider blocks some GitHub runner addresses, on every port, because
of the address's reputation (#2533). So the two steps that open an SSH
connection from a runner, "Read active tier revisions" in CI and "Configure SSH"
in CD, go through a Cloudflare Tunnel:

```text
GitHub runner ---> Cloudflare <--- cloudflared on the production host ---> sshd
```

- `scripts/ci/deploy/route-ssh-through-tunnel.sh` makes a test connection
  through the tunnel. If it works, the job uses the tunnel and logs
  `SSH route: tunnel.` Otherwise SSH stays direct and it logs
  `SSH route: direct (<reason>).` A tunnel outage at that point does not stop a
  deployment.
- The choice is made once per job. If the tunnel fails later in a deployment, the
  deployment fails like any lost SSH connection.
- SSH keys and strict host-key checking are the same on both routes. SSH is
  encrypted from the runner to the host, so Cloudflare carries it but cannot read
  it.
- A Cloudflare Access policy admits only two service tokens: `aihub-be-cd`, and
  `aihub-be-restore-rehearsal` for the rehearsal reports.
  `cloudflared` checks that decision again before it contacts sshd.
- The tunnel helps CI and CD only. It does not change how API callers reach the
  host.
- It carries SSH only. A blocked runner still cannot call the public API, so the
  caller-IP check then asks from the host and logs `asking from the host`.

**Install on the host.** The container uses the host network to reach sshd on
loopback, opens no public port, and serves its status on `127.0.0.1:20241`.
Copy `ops/tunnel/cloudflared.compose.yml` to `~/aihub-cloudflared/` on the host.
Then write the tunnel token from a workstation signed in to the AIHUB Cloudflare
account. The token goes over standard input, so it is in no command line:

```sh
cf tunnels token get <tunnel-id> --quiet | tr -d '"[:space:]' | ssh <user>@<host> \
  'sudo -n docker run -i --rm --network none -v "$HOME/aihub-cloudflared:/t" alpine:3.20 \
     sh -c "umask 077; cat > /t/token; chown 65532:65532 /t/token; chmod 400 /t/token"'
```

Start it, and expect `"status":200` and four ready connections:

```sh
sudo -n docker compose -f ~/aihub-cloudflared/cloudflared.compose.yml up -d
curl -s http://127.0.0.1:20241/ready
```

**Restart or upgrade.** Do it when no deployment is running, because an open SSH
session through the tunnel is cut. To restart:
`sudo -n docker restart aihub-cloudflared`. To upgrade, change the image in the
compose file and the version and checksum in the script together, copy the
compose file to the host, and run `up -d` again.

**Rotate the service token.** It expires on **2027-12-24**; after that every job
uses direct SSH. In Cloudflare Zero Trust, rotate the client secret of
`aihub-be-cd` and keep the previous one valid for a few hours. Set
`VPS_TUNNEL_CLIENT_SECRET` in the `production` environment, then confirm that the
next CI run on `main` logs `SSH route: tunnel.` If the token has leaked, do not
keep the previous secret valid. `aihub-be-restore-rehearsal` expires on
**2027-12-28**; rotate it the same way, with the secret in the
`restore-rehearsal` environment.

**Deploy while the tunnel is down.** Nothing needs changing, because the job uses
direct SSH. If direct SSH also fails, continue below.

#### When a runner cannot reach the host over SSH

This applies when a job logs `SSH route: direct` and the direct connection then
times out. Both steps stop after three connection timeouts and
log `class=connection_timeout`, the runner's public address, and whether the
host answered on port 443. They never log the host's address, user, or port.

1. Check that the host is up from another network: `ops/status.sh`, or the
   public `/health` route. If the host is down, this section does not apply.
2. Check the tunnel on the host with the `/ready` command above, and read
   `sudo -n docker logs --tail 50 aihub-cloudflared`.
3. If the host is up, use "Re-run failed jobs" on that run. GitHub assigns
   another runner, and both steps come before any change on the host. If the
   failed run is CI, CD starts by itself once CI passes.
4. If two re-runs also fail, stop and record the `SSH setup diagnostics` line of
   each attempt in #2533. Do not open another public port: the block covers every
   port.

#### Registry credentials

| Credential        | Scope                             | Lives in                                                          |
| ----------------- | --------------------------------- | ----------------------------------------------------------------- |
| `GHCR_READ_TOKEN` | `read:packages`                   | `production` environment secret; on the host only during a deploy |
| `GHCR_PULL_TOKEN` | `read:packages`, `write:packages` | `production` environment secret; the CI publisher job only        |

CD logs the host out of GHCR when the deploy ends, and a failed logout fails the
run. After the first deploy with this change, check the host once. Do not use
the `docker logout` message as evidence: Docker 29 answers
`Removing login credentials for <registry>` even for a registry it never held.
Read the credential store instead. Root's `/root/.docker/config.json` must be
absent or hold no `ghcr.io` entry under `auths`. An operator with Docker access
and no root shell mounts it read-only and counts matches without printing the
file:

```sh
sudo -n docker run --rm --pull=never --network=none --entrypoint sh \
  -v /root/.docker:/d:ro "$(sudo -n docker ps --filter name=app --format '{{.Image}}' | head -1)" \
  -c 'if [ -f /d/config.json ]; then grep -c ghcr.io /d/config.json || true; else echo no-config; fi'
```

`no-config` or a count of `0` means no login was left behind. Any other count
means one was, so investigate before the next deploy. The token holds only
`read:packages`, so a credential that does persist cannot push an image.

Restrict the `production` environment's deployment branches to `main`. The CI
image boot job runs for pull requests without entering this environment; only
the separate publisher job enters it to push the booted image. CD's
`workflow_run` jobs also enter `production`; their workflow runs on the default
branch (`main`), while the trigger and resolve-job condition verify that the
completed CI run itself came from a push to `main`.

The workflow uses the commit SHA as the only release tag; nothing publishes
`latest`, so a rollback remains the immutable-image procedure above pointing at
the earlier release's digest. Keep all runtime, database, Vault, and downstream credentials
in the VPS/Vault setup; never add them to GitHub Actions or the repository.

Before any host change, CD fetches `main` and requires the completed CI run's
SHA to still be its tip. It reads the running revision of each enabled tier
from `org.opencontainers.image.revision` and refuses a target that is already
running or older than that revision. To intentionally deploy an older release,
use the deliberate rollback procedure in #289; rerunning an old CI run is not
a rollback mechanism.
