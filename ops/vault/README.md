# AIHUB Vault bootstrap

This directory contains the non-secret Vault policy and Agent template used by
AIHUB. It never contains a Vault address, token, role ID, secret ID, or runtime
credential.

## KV paths

The existing KV v2 mount is the source of runtime secrets:

```text
secret/aihub/{environment}/ai-speaking
secret/aihub/{environment}/ai-writing
secret/aihub/{environment}/seaweedfs
secret/aihub/{environment}/resend
secret/aihub/{environment}/user-access-jwt
secret/aihub/{environment}/database
secret/aihub/{environment}/database-migration
secret/aihub/{environment}/database-pooler
secret/aihub/{environment}/redis
secret/aihub/sandbox/sandbox-assertion
secret/aihub/shared/email-limits
secret/aihub/{environment}/email-outbox
secret/aihub/{environment}/web-session
secret/aihub/{environment}/auth-mfa
secret/aihub/{environment}/legacy-content-backend
```

`{environment}` is the Deployment secret realm: `production` or `sandbox` on the
production host, each read by its own AppRole and Vault Agent
([ADR-0244](../../docs/adr/0244-sandbox-is-its-own-deployment-secret-realm.md)).
Only the Sandbox realm holds `sandbox-assertion`, and both realms read the
Shared connections at `secret/aihub/shared/email-limits`.

All bundles except database, Redis, sandbox-assertion, and database-migration
are part of the V1
runtime-secret document. Those bundles are rendered into separate
documents because they are process bootstrap configuration. The
`database-migration` bundle renders into its own host directory (ADR-0246)
and only `migrate`/`migrate-sandbox` mount it. The
Speaking question catalog uses the SeaweedFS bundle to create short-lived read
URLs for the public sample-audio endpoint, and the Resend bundle supplies the
verification-email provider credential. The `web-session` bundle holds the one
static secret the Customer Web BFF proves itself with on the Web Session routes;
it is required in production and staging. Provisioning its KV value can precede
the release, but rendering its new root key would break the previous image's
strict document reader. Keep the live templates unchanged until all old-image
consumers are stopped, then render and replace the image in the same maintenance
window. Follow the [coordinated release and rollback sequence](../../docs/operations/deploy-vps.md#release-order-when-a-rollout-adds-a-runtime-secret).

## Policy bootstrap

Run these commands from an operator-controlled session, never from AIHUB and
never with the application machine identity:

```powershell
vault policy write aihub-development-runtime ops/vault/policies/aihub-development-runtime.hcl
vault policy write aihub-staging-runtime ops/vault/policies/aihub-staging-runtime.hcl
vault policy write aihub-production-runtime ops/vault/policies/aihub-production-runtime.hcl
```

The repository also includes an explicit operator-only provisioning helper. It
expects a mode-700 directory with `ai-speaking.json`, `ai-writing.json`,
`seaweedfs.json`, `resend.json`, `user-access-jwt.json`, `email-outbox.json`,
`web-session.json`, `auth-mfa.json`, and `legacy-content-backend.json` containing only the flat bundle keys. It passes file paths
to the Vault CLI, never secret values:

```powershell
$env:AIHUB_VAULT_PROVISION_ALLOW = 'true'
$env:AIHUB_VAULT_ENVIRONMENT = 'staging'
$env:AIHUB_VAULT_CREDENTIALS_DIR = 'C:\secure\aihub-vault\staging'
$env:AIHUB_VAULT_AGENT_CIDR = '172.16.2.1/32'
$env:AIHUB_VAULT_SECRET_ID_FILE = 'C:\secure\aihub-vault\staging\secret-id'
# Required when database-pooler.json is present:
$env:AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE = 'C:\secure\aihub-vault\staging\secret-id-pgbouncer'
bun run vault:provision
```

The helper preflights every selected credential bundle, required Secret ID
destination setting, and policy file before its first Vault write or Secret ID
replacement.

A `sandbox` run also reads `secret/aihub/production/<name>` for each bundle it
writes, so the operator token needs read access to the Production realm. It
refuses the run when a Sandbox value appears anywhere in the Production bundle
of the same name, whatever the field is called and including single keys inside
an encoded key set; key identifiers (`key_id`, `current_key_id`) may match. The
error names the bundle and field, never the value, and an unreadable Production
bundle fails the run too. `sandbox-assertion` has no Production counterpart. The
copies [ADR-0244](../../docs/adr/0244-sandbox-is-its-own-deployment-secret-realm.md)
decision 6 still names are exempt: `ai-speaking`, `ai-writing`,
`legacy-content-backend` and `web-session`. Each leaves the exemption list in
the script when its Sandbox credential is issued (#2481, #2482, #2483, #2375).

`ai-writing.json` requires `token` and accepts a separate dev-only bearer as
`practice_preview_token` for the [Wispace Sandbox pilot](../../docs/adr/0202-writing-practice-sessions.md#wispace-sandbox-pilot).
Provisioning replaces the Writing KV record. Include the preview field in each
replacement while the pilot is enabled, even when rotating only the standard
credential. Remove it from the bundle once pilot traffic has stopped and the
disabled Sandbox slot is serving.

For every realm except `sandbox`, `ai-writing.json` also accepts the optional
`privacy_erasure_token` field for customer end-user erasure
([ADR-0254](../../docs/adr/0254-persist-writing-practice-history-behind-an-embedded-iframe.md),
decision 25). Sandbox bundles carrying it are refused. Vault Agent renders it
to `/run/secrets/aihub/writing-privacy-erasure-token` (empty when absent).
Because provisioning replaces the entire `ai-writing` record, keep
`privacy_erasure_token` in each replacement once it is configured.

For every realm except `sandbox`, `ai-speaking.json` also accepts the optional
`privacy_erasure_token` field for customer end-user erasure
([ADR-0231](../../docs/adr/0231-durable-cross-store-erasure-recovery.md#amendment-2027-01-02-2781-ai-speaking-erasure),
[AI Speaking erasure contract](../../docs/contracts/ai-services/ai-speaking-privacy-erasure-v1.md),
#2781). Sandbox bundles carrying it are refused. Vault Agent renders it to
`/run/secrets/aihub/speaking-privacy-erasure-token` (empty when absent).
Because provisioning replaces the entire `ai-speaking` record, keep
`privacy_erasure_token` in each replacement once it is configured.

`legacy-content-backend.json` contains only `internal_key`: the key AIHUB sends
as `X-Internal-Key` to the Legacy Content Backend, the same value as
`InternalApiKey` in Wispace's own configuration (#2250). The app treats the bundle
as optional, but the Agent template reads it, so the KV record and the runtime
policy's read grant must exist before an Agent renders that template. A present
key must use the token68 alphabet (`A-Z a-z 0-9 . _ ~ + / -`, `=` only at the end).

`web-session.json` is required by the helper for the selected environment. It
contains only `client_secret`, shared with the Customer Web BFF. It must be at
least 32 random bytes — 43 or more characters of base64, base64url, or hex —
and the app refuses to boot a shorter value, or one with characters outside the
base64 alphabet:

```json
{
  "client_secret": "<base64 of 32 random bytes>"
}
```

Generate it with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`.

Each Deployment secret realm has its own `web-session` value
([ADR-0273](../../docs/adr/0273-sandbox-web-session-client-secret-is-tier-specific.md),
amending ADR-0244 decision 6). The Sandbox value must differ from Production's
and is also configured in the host secret files of the separate
`frontend-sandbox` service and, for the demo pages, of the Production `frontend`
service. A rotation updates Vault and both files. The helper already writes the
`web-session` bundle for the selected environment, so #2375 is a data cutover: provision the distinct Sandbox KV
value and the matching BFF host secret in one window.

Every value in a bundle file is a string. In `email-outbox.json` that includes
`keys`, which is a JSON object **encoded as a string**, mapping each key id to 32
random bytes in base64. The template inserts that string into the rendered
document as-is, so it must be valid JSON:

```json
{
  "current_key_id": "k2026-10",
  "keys": "{\"k2026-10\": \"<base64 of 32 random bytes>\"}"
}
```

Generate a key with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`.
To rotate, add the new id to `keys`, point `current_key_id` at it, and keep the
old id until no queued request still needs it (see the email outbox runbook).
Never reuse an id for different key material: an envelope sealed under the old
material no longer opens, and the outbox treats such a payload as unreadable.

`AIHUB_VAULT_AGENT_CIDR` is the address **Vault records as the login source**.
That is not the Agent container's IP. The Agent and Vault sit on separate Docker
networks, so Docker NATs every cross-network connection to the Vault-side
gateway before Vault sees it. On the production host that is `172.16.2.1/32`
while the Agent's own address is `172.16.7.x`, and no login from the Agent is
ever attributed to `172.16.7.x`. Read this value from a rejected login in the
Vault audit log, not from `docker inspect`.

Because every container on the host is NATed to that same gateway, this
constraint blocks logins from outside the VPS but does not distinguish one
container on it from another. The `secret_id` provisioned below is the
per-Agent factor: a container holding the role ID and reaching the same gateway
still cannot log in. The policy additionally limits what the resulting token
can read.

`auth-mfa.json` contains `current_key_id` and `keys`, both strings. `keys` is a
JSON object encoded as a string and maps key IDs to 32-byte base64 AES keys.
Keep previous key IDs in the map while enabled factors still reference them;
the new runtime reads this separate file, which the previous image ignores.
Provision this bundle and render the file before deploying the writer release.

The role is provisioned with `bind_secret_id=true` and no Secret ID TTL or use
limit. The helper mints the Secret ID under a five-minute response wrap and
unwraps it directly into `AIHUB_VAULT_SECRET_ID_FILE` (and the PgBouncer file
when applicable), so the value is never printed. The wrapping token is supplied
through `VAULT_TOKEN` only to the `vault unwrap` child process; it is not a
process argument, and the operator session keeps its original token. The Agent
mounts both files and re-authenticates on its own after a restart or a revoked
token.
`secret_id_bound_cidrs` stays as a second, off-host boundary. Each runtime and
PgBouncer role also has a 12-per-minute login quota with a one-minute block;
the `role` parameter on `sys/quotas/rate-limit` works in Vault Community
Edition. On role-ID or Secret ID
compromise, rotate the AppRole: both credential files change together and the
Agent restarts. See [ADR-0171](../../docs/adr/0171-vault-runtime-login-requires-a-secret-id.md).

The helper writes the selected policy, creates an AppRole with a short token
TTL and bounded maximum TTL, and writes the runtime KV bundles. If the
operator-only directory also contains `database-pooler.json`, the helper
validates its capacity evidence and approvals, then writes the separate
`database-pooler` bundle. Pooler provisioning is optional until the rollout
gate in the deployment runbook is met. Each realm holds only the fields its own
Runtime tier reads, and the helper refuses a bundle carrying the other tier's
field.

- **Production** (`AIHUB_VAULT_ENVIRONMENT=production`): `database.json` has
  `url` and `email_wal_url`; `redis.json` has `url` and, optionally,
  `identity_cache_hmac_key`. The directory also holds `email-limits.json` with
  the Shared connections (email budget, email rate and optional recovery ramp),
  which the helper writes to `secret/aihub/shared/email-limits`.
- **Sandbox** (`AIHUB_VAULT_ENVIRONMENT=sandbox`): `database.json` has
  `sandbox_url`, `sandbox_email_wal_url` and `sandbox_control_plane_read_url`;
  `redis.json` has `sandbox_url` (the `redis-sandbox` instance) and,
  optionally, `sandbox_identity_cache_hmac_key`; `sandbox-assertion.json`
  holds the signer. Pooler URLs take the same `sandbox_` prefix.
- **Migration bundle** (ADR-0246): `database-migration.json` has only `url`
  (Production) or `sandbox_url` (Sandbox) — the owner-role URL
  (`aihub_production_owner` / `aihub_sandbox_owner`). The runtime `database`
  bundle's URL is the runtime role (`aihub_production_runtime` /
  `aihub_sandbox_runtime`) and never carries the owner credential. Each
  tier's policy reads only its own `secret/aihub/<tier>/database-migration`.

`sandbox_control_plane_read_url` is a Shared connection: a least-privilege
Postgres login for the Sandbox process that can select the Organization,
API-key, and identity-configuration columns used for request authentication,
including `organizations.created_by_user_account_id` for the Sandbox account cap,
and update `api_keys.last_used_at`. It also reads the End-User erasure fence and
records progress on Sandbox erasure steps, which row policies enforce
(ADR-0231). It cannot change any other control-plane data.

`email-limits.json` holds `email_send_budget_url`, a dedicated login on the
Production database with access only to `email_daily_send_budgets`,
`email_send_rate_url`, the `aihub_email_limiter` user on `redis-production`
(`redis://aihub_email_limiter:<password>@redis-production:6379/2`, ADR-0245),
for the Resend account-wide email pace, and optionally `breaker_recovery_url`,
the `aihub_breaker_recovery` user on `redis-production` for the shared AI
Service recovery ramp (ADR-0201). Every deployment using the Resend account
shares the email pace. A reader tolerates `breaker_recovery_url` absent
(ADR-0128). Activate in order: ship the reader release first; then, in a later
release, render the key in the connection template and provision it in Vault;
only after every active, candidate and rollback image can read it, set
`AIHUB_BREAKER_RECOVERY_PHASES`. While phases are blank the gate stays off and
no Redis connection is opened even when the URL is present. When phases are set
without a URL, startup fails on `AIHUB_BREAKER_RECOVERY_REDIS_URL`.
The WAL URLs are direct PostgreSQL connections for dedicated `LOGIN
REPLICATION` users with `pg_monitor` access, one per environment database.
They bypass PgBouncer and are not pooler credentials.

When approved, `database.json` may additionally include distinct pooler URLs
for the runtime, control-plane, read, and email-budget connection roles. The
connection template renders these optional keys; a runtime with
`AIHUB_DATABASE_POOLER_ENABLED=true` fails closed if any required role URL is
missing. The operator CLI and migration entrypoint always select direct URLs.

`database-pooler.json` is a separate strict bundle. It contains the measured
`max_connections` (currently held at 100), dated evidence for reserved slots,
owner-approved operational headroom, a `max_client_conn` cap, separate
PgBouncer admin/stats credentials, an owner-approved attestation that the direct
clients and aliases cover the complete cluster-client inventory, an
owner-approved `capacity_evidence_valid_through` date, and every direct client's
approved pool maximum and process overlap. Expired capacity evidence blocks
provisioning. Each alias names one
of `aihub-be`, `ai-writing`, `ai-speaking`, or `ai-portal` and records its target host/database,
`max_db_connections`, approved client pool maximum and process overlap, a
per-alias client cap, owner evidence, and its database users/passwords. All four
AIHUB application budgets must be present. One app may reuse its existing
credential across its aliases; different apps must use separate existing
credentials. This does not create or change PostgreSQL roles. The validator
checks that the sum of the four configured `AIHUB_POSTGRES_POOL_MAX_*` values
matches the AIHUB BE aliases' `client_pool_max` values, that alias client caps
equal pool maximum times overlap,
`max_client_conn` includes all alias caps plus admin/stats slots, and backend
caps plus direct clients and headroom fit under the PostgreSQL connection
budget after reserved slots. No target cap is implied by historical
measurements; owner evidence is required before this bundle can be provisioned.
The separate `aihub-{environment}-pgbouncer` AppRole can read only this bundle;
the application runtime identity cannot read it.

Use a dedicated Redis ACL user limited to the two keys the limiter touches: the
pacing key `aihub:resend:email-send-rate:last-reservation-ms` and the
provider-outage state `aihub:resend:email-provider-outage` (ADR-0122). Declare it
in the `redis-production` config file with exactly this grant, replacing
`<password>` and `<limiter-db>` (`2`):

```text
user aihub_email_limiter on ><password> resetkeys ~aihub:resend:email-send-rate:last-reservation-ms ~aihub:resend:email-provider-outage -@all +select|<limiter-db> +client|setinfo +info +eval +time +get +set +hget +hmget +hset +hdel +pexpire +del
```

`SELECT` is limited to the limiter database; `CLIENT SETINFO` and `INFO` are
what ioredis sends on connect; the rest are the commands the limiter's scripts
call. `redis-email-send-rate-limiter.acl.spec.ts` compares this line with the
keys and commands in the source, so a script that reads a new key or runs a new
command fails CI until this grant is updated. Redis refuses an ungranted key with
`NOPERM` and the limiter then reports itself unavailable, so no email is sent;
apply any change to this line to the config file and, with `ACL SETUSER`, to
the running Redis. Verify authentication and a read-only script with that user, and use
`ACL DRYRUN` to verify `SET` access without reserving a real send slot.

The shared AI Service recovery ramp (ADR-0201) uses a second dedicated Redis
ACL user limited to the `aihub:breaker-recovery:` keyspace (the pool state
keys, one hash per pool) and the database that holds it. Declare it in the
`redis-production` config file with exactly this grant, replacing `<password>`
and `<recovery-db>`:

```text
user aihub_breaker_recovery on ><password> resetkeys ~aihub:breaker-recovery:* -@all +select|<recovery-db> +client|setinfo +info +eval +time +hmget +hset
```

`redis-ai-service-recovery-gate.acl.spec.ts` compares this line with the key
pattern and commands in the source. When the Redis ACL user or keyspace grant is
missing, Redis refuses the script and the gate fails closed and refuses dispatch
to the protected pool instead of bypassing the shared limit.

Deliver both the Role ID and the Secret ID to Vault Agent through the
deployment secret channel; never commit or paste either into an issue. Both are
host files owned by `10001:10001` with mode `0600`.

The AppRole policy must be read-only and must not receive `root`, `sys`, auth
management, write, delete, or broad-list capabilities. Revoke bootstrap/root
sessions after provisioning and verify the resulting identity with a manual
smoke test.

## Agent template

`templates/runtime-secrets.json.ctmpl` renders the JSON shape consumed by the
AIHUB runtime-secret provider. `templates/auth-mfa-secrets.json.ctmpl` renders
the separate MFA keyring. `templates/connection-secrets.json.ctmpl` renders
database, Redis, and sandbox bootstrap material. The email WAL login is rendered
to its own `email-wal-secrets.json` file so N-1 images can ignore its new fields.
`templates/database-migration.json.ctmpl` renders the owner URL to
`database-migration.json` in the separate migration host directory
(`AIHUB_MIGRATION_SECRETS_HOST_DIR` / `AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR`),
mounted only by `migrate`/`migrate-sandbox`. Provision the
`database-migration` bundle before deploying the Agent template that renders
it: the Agent health check requires the rendered file.
`agent/aihub-pgbouncer.hcl`
and its three templates render PgBouncer config, per-app userlist credentials,
and the dedicated exporter credential into a separate host directory. Set
`AIHUB_VAULT_ENVIRONMENT` in each Agent. The four runtime templates render to
the shared runtime directory; the pooler templates render to the separate
PgBouncer directory.

The database lane exercises the production PgBouncer path with synthetic data.
It starts an ephemeral Vault dev server and temporary read-only AppRole, then
runs the pinned Vault Agent image with `agent/aihub-pgbouncer.hcl` and all three
production PgBouncer templates. The resulting files are consumed by the pinned
PgBouncer and PostgreSQL images; the probe checks application, admin, and stats
authentication, the metrics credential document, and a synthetic A-to-B
rotation. After writing version B, it restarts the ephemeral Agent to force a
fresh render from the same production HCL and templates before it restarts
PgBouncer. The generated files stay under `temp/` and are removed after the
probe; credential values and rendered files are not printed or uploaded. Vault,
PgBouncer, and the fixture PostgreSQL server use an isolated Docker network;
only ephemeral loopback ports are published to the probe process.

PgBouncer's auth-file format surrounds values with double quotes and represents
an embedded double quote by doubling it. Backslashes remain literal and must
not receive JSON escaping. In the pinned PgBouncer 1.26.1 parser, the quoted
password field must be shorter than 65,531 bytes after quote doubling; the
parser rejects a field at or above that length ([`MAX_PASSWORD` in the pinned
parser](https://github.com/pgbouncer/pgbouncer/blob/pgbouncer_1_26_1/include/bouncer.h)).
The bundle validator does not enforce this parser limit. This encoding fix
preserves its existing acceptance policy and does not make a longer credential
usable by PgBouncer.

The rendered file must be readable only by the AIHUB service account. Its
directory must not be world-readable, and the file must not be copied into
application logs, images, backups, or source control.

## Safe verification

Use the repository's opt-in `bun run vault:smoke` command only with a dedicated,
non-root AppRole identity. It reports path access and policy failures without
printing Vault responses or secret values. It is not part of CI or the default
verification loop. Set `AIHUB_VAULT_SMOKE_AUTH_METHOD=approle` as proof that
the operator authenticated through the intended machine-identity flow. The
check uses Vault capability reads for unrelated paths rather than performing a
write/delete probe.

## Login visibility

The per-role login quota refuses a burst. The Secret ID stops a container
without it from succeeding, and the audit device makes every attempt visible,
including a single failed login that the quota does not reject. On the Vault
host, filter the file audit device for failed runtime logins (replace the path
with the one in `vault audit list`):

```sh
sudo jq -c 'select(.request.path == "auth/approle/login" and
  (.request.data.role_name | startswith("aihub-")) and
  ((.response.errors // []) | length > 0)) |
  {time, role: .request.data.role_name, from: .request.remote_address}' \
  /var/log/vault/audit.log | tail -n 50
```

An Agent with both credential files does not produce failed logins on restart.
Any line in that output is an unexplained runtime login attempt: find the source
container before treating it as noise. Run this after each Agent restart and on
the daily operator pass. See
[Vault runtime secrets](../../docs/operations/vault-runtime-secrets.md#login-visibility).
