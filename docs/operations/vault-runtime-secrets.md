# Vault-backed runtime secrets

Production uses Vault Agent-rendered files. Local development and tests may use
an explicit `.env` source; production and staging never fall back to it.

For disaster recovery of shared Vault state, use the
[Vault recovery runbook](vault-recovery.md). Runtime bundle rotation and
disaster recovery use different procedures.

## Source selection

AIHUB supports two explicit sources:

- `AIHUB_RUNTIME_SECRET_SOURCE=env` — development/test only.
- `AIHUB_RUNTIME_SECRET_SOURCE=agent-file` plus
  `AIHUB_RUNTIME_SECRETS_FILE=<agent-rendered JSON path>` — downstream AI,
  Resend, JWT, and SeaweedFS credentials.
- `AIHUB_RUNTIME_CONNECTION_SECRETS_FILE=<agent-rendered JSON path>` —
  database, Redis, sandbox signing material, and the optional identity-cache
  HMAC key. The process bootstrap selects the production or sandbox connection
  before Nest wiring. The Redis bundle keys are `identity_cache_hmac_key` and
  `sandbox_identity_cache_hmac_key`.
- `AIHUB_EMAIL_WAL_SECRETS_FILE=<agent-rendered JSON path>` — the direct
  replication login for email delivery WAL. It stays in a separate document so
  previous images can ignore this newly added secret.
- `AIHUB_AUTH_MFA_SECRETS_FILE=<agent-rendered JSON path>` — the separately
  rendered TOTP secret keyring. It stays outside the existing strict runtime
  JSON document so an N-1 image can keep reading its unchanged schema.

If a required bundle is missing or malformed, startup fails closed. A process
that has already loaded a valid snapshot keeps using its in-memory snapshot
during a temporary Vault/Agent outage; it does not read Vault per request.

## Migration sequence

1. Apply the matching policy from `ops/vault/policies/` with an operator
   session. Never use the AIHUB runtime identity for policy administration.
2. Create the KV v2 bundles: `ai-speaking`, `ai-writing`, `seaweedfs`,
   `resend`, `user-access-jwt`, `database`, and `redis`; the Sandbox realm also
   holds `sandbox-assertion`, which Production neither renders nor may read
   (ADR-0244).
   Before deploying an MFA writer, also provision `email-outbox`, `web-session`,
   and `auth-mfa`; the latter contains `current_key_id` and a JSON string of
   key IDs mapped to 32-byte base64 keys.
3. Provision the environment AppRole with a response-wrapped Secret ID, install
   the role ID and Secret ID files for the Agent, and configure Vault Agent to
   render all four files under the AIHUB service account ([ADR-0171](../adr/0171-vault-runtime-login-requires-a-secret-id.md)).
4. Set the rendered-file paths in the deployment config channel. Do not put
   runtime credential values in `.env.production`.
5. Start one instance and run the opt-in AppRole smoke test. Verify health,
   Speaking/Writing dispatch, authentication, and redacted logs. The N-1 image
   ignores the new standalone MFA file and ignores the two new outbox kinds via
   the already-deployed unknown-kind reader; only the MFA writer release emits
   those kinds.
6. Roll the change across the deployment only after the first instance is
   healthy, then remove the migrated long-lived credentials from deployment
   environments.

Identity-cache integrity uses a reader-first rollout. First deploy the
optional-key reader while the rendered Redis bundle still omits both keys; it
bypasses Redis identity entries when they are absent. After every serving
process runs a reader-capable image, a later release adds independent
`randomBytes(32)` base64url keys for each environment to the Vault Redis bundles
(`identity_cache_hmac_key` and `sandbox_identity_cache_hmac_key`) and updates
the Agent template. Rotate one active key at a time; old entries become misses
and rebuild. Rollback must remain on a reader-capable image while either key is
present; a pre-reader image must not return while signed entries remain in
Redis.

## Rotation and rollback

Rotation is startup-only:

1. Write the replacement credential to a new KV version while the old one is
   still valid.
2. Confirm Agent renders the new snapshot without printing it.
3. Restart instances gradually and run health plus one safe downstream request.
4. Retire the old credential only after every instance is healthy. For the
   `email-outbox` keyring, distribute the new version to every instance while
   keeping the old version current; only then switch the current version and
   restart all instances. Retain an old key while queued ciphertext uses it or
   while an active recipient counter uses its version:

   ```sql
   SELECT split_part(payload_ciphertext, '.', 2) AS key_version,
          count(*) AS queued_requests
   FROM email_delivery_requests
   WHERE status = 'queued'
     AND payload_ciphertext IS NOT NULL
     AND split_part(payload_ciphertext, '.', 1) IN ('v1', 'v2')
     AND split_part(payload_ciphertext, '.', 2) <> ''
   GROUP BY 1
   ORDER BY 1;

   SELECT key_version, count(*)
   FROM auth_email_recipient_rate_limits
   WHERE expires_at > now()
   GROUP BY key_version;
   ```

   Run both queries against the Production and Sandbox outbox databases. Remove
   an old key only when the first query has no row for that version and the
   second query has no active counter for it. The queries expose versions and
   counts only. The application deletes expired counters at startup and hourly;
   wait for cleanup as well as expiry before removing a version. At startup, the
   scheduler logs queued versions missing from its keyring before its first pass;
   restore the version and restart before that pass so the queued messages can
   still be dispatched.

   Undeliverable Recipient listings are the third retention check, and the
   one a premature removal breaks silently (#2307, ADR-0234): while any
   active listing carries a version an instance lacks, that instance holds
   every dispatch, reserves nothing, and spends no attempt. Add this query
   to the two above, in both databases, and follow the rollout order in
   [email-outbox.md](email-outbox.md#undeliverable-recipient-key-retirement-2307):

   ```sql
   SELECT key_version,
          count(*) FILTER (WHERE removed_at IS NULL) AS active,
          count(*) FILTER (WHERE removed_at IS NOT NULL) AS closed
   FROM undeliverable_recipients
   GROUP BY key_version
   ORDER BY key_version;
   ```

   Remove an old `email-outbox` key only when that query has no row for the
   version in either database and 365 days have passed since the last
   reference ended, covering PostgreSQL backups. A compromised key is
   removed once its active listings are re-keyed, never while it is
   `current_key_id`. A restored backup needs the referenced keys back
   (#365, #876).

   This retention rule is enforced, not remembered: an instance that boots with
   a keyring missing a version whose counters are still inside their 24-hour
   window refuses to start (#1130), with a log line naming each dropped key
   version and the time its windows expire. An instance that boots while the
   database is unreachable still serves health - the image-boot contract - but
   its keyring gate stays unresolved, one error line is logged, and no outbox
   pass runs until the counter table becomes readable and the gate passes, so
   the ceiling is never reset either way; the queue-age alert is what surfaces
   a stuck gate. If a restart fails with
   `email outbox keyring no longer retains key versions with live
authentication-email recipient windows`, restore the dropped version to the
   keyring and restart, or wait for the named expiry and let the hourly
   cleanup delete the counters before pruning again. A pruned-version restart
   never silently resets the per-recipient ceiling.

Rollback restores the previous approved KV versions, restarts Vault Agent and
the application, and repeats the same checks. It never reintroduces a
production `.env` fallback. Hot reload, per-request Vault reads, and automatic
rotation orchestration remain out of scope.

## MFA keyring rotation

Routine rotation preserves each seed; it is not compromise recovery. For a
possibly exposed seed, use the [incident procedure](incident-response.md#totp-seed-or-mfa-key-exposure)
instead. Do not print a keyring, seed, or ciphertext. The following commands
print only key IDs, counts, and the inspected database target.

1. Coordinate with the credential inventory in #365. Add a new independent
   32-byte base64 key to the `auth-mfa` bundle, keeping every old key and the
   old `current_key_id`. Let Agent render and restart every instance gradually.
   Match each instance's `mfa_keyring_loaded` start log to its container start
   time and deployment: `current_key_id` must still be the old ID and
   `loaded_key_ids` must include both IDs. Check Production and Sandbox, all
   serving slots and any retained slot that may be reactivated; a CLI snapshot
   is not proof of what the serving processes loaded.
2. Only after all instances hold both keys, switch `current_key_id` to the new
   ID and restart every instance again. Confirm the new current ID and both
   loaded IDs in each new start log. Do not start re-sealing with mixed current
   IDs or retire keys while an older process or operator command can write them.
3. Resolve the active Production and Sandbox Compose services with
   `APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status` as in
   [deployment operations](deploy-vps.md#mfa-keyring-maintenance). Set
   `production_service` and `sandbox_service` to those exact service names and
   `new_key_id` to the new ID. Run from the deployment directory:

   ```sh
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     exec -T "${production_service:?resolve the active Production service}" \
     node scripts/runtime/runtime-entrypoint.mjs --timeout-seconds 1800 \
     scripts/cli/cli.mjs mfa:key-status --deployment production
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     exec -T "${production_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
     --timeout-seconds 1800 scripts/cli/cli.mjs mfa:reseal \
     --target "${new_key_id:?set the current MFA key ID}" --deployment production

   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     --profile sandbox exec -T "${sandbox_service:?resolve the active Sandbox service}" \
     node scripts/runtime/runtime-entrypoint.mjs --timeout-seconds 1800 \
     scripts/cli/cli.mjs mfa:key-status --deployment sandbox
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     --profile sandbox exec -T "${sandbox_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
     --timeout-seconds 1800 scripts/cli/cli.mjs mfa:reseal \
     --target "${new_key_id:?}" --deployment sandbox
   ```

   MFA commands use `DATABASE_URL`, not `CONTROL_PLANE_DATABASE_URL`.
   The operator connection loader selects the direct `database.url` (`aihub`)
   in a Production container and direct `database.sandbox_url`
   (`aihub_sandbox`) in a Sandbox container, bypassing PgBouncer. Auth's factor
   repository also uses that tier's runtime client, so both databases can hold
   pending and enabled factors. `--deployment` checks the inspected database
   name; it does not select or redirect a connection. Stop on a mismatch.

4. Each pass uses 100-row batches by default (`--batch-size 1..1000`), with an
   optional `--dry-run true` preview that decrypts but does not persist. It
   preserves the factor ID, status, Recovery Code revision, and replay counter;
   only key ID and ciphertext change, conditional on the factor ID and both
   original encryption fields. Source key IDs are snapshotted at the start so
   a further switch during the run is not followed backwards. Do not switch
   `current_key_id` while a re-seal runs. Keep all keys during any overlap.
   The final `remaining` count still includes references to a further key, so
   such a run is not reported as successful.
   `mfa_reseal` reports scanned, resealed, changed, unreadable, and remaining
   counts. An unreadable row or a non-preview run with any remaining reference
   exits non-zero. Investigate missing keys or corrupt rows; do not repeatedly
   retry a bad seed as a credential failure. After a crash, timeout, or partial
   run, rerun against the latest current ID; a `--timeout-seconds` expiry exits
   `124` without a summary, and the rerun is safe: committed rows are skipped,
   conditional writes cannot overwrite removal or re-enrollment, and
   `mfa:key-status` shows the current references. No audit table or plaintext
   export is created.
5. Rerun `mfa:key-status` in **both** containers. `loaded: false` marks a
   referenced ID absent from that command's loaded keyring. Record the UTC
   time when the last reference to each old key ended, the two reports, and
   every instance's loaded IDs in the private operator change record (#365).
   Retire a non-compromised key only after both databases show zero references
   and **365 days since the last reference ended**, covering the longest
   PostgreSQL backup retention. Recheck both reports immediately before removal.
   Any new reference restarts that clock; rows disappearing from the live
   database do not invalidate ciphertext already in backups.

Rollback switches `current_key_id` back to the previous ID and restarts every
instance **while retaining both keys**, including the new one: already re-sealed
factors need it. Do not restore a single-key snapshot. If a key is compromised,
do not remove it while it is `current_key_id`. Follow the
[incident procedure](incident-response.md#totp-seed-or-mfa-key-exposure):
distribute a new key, confirm it from the start log, switch and confirm the
current ID on every instance, and capture affected accounts in both databases.
Before any re-seal, choose exactly one incident branch: **A**, re-seal in both
tiers to preserve MFA access, remove the old key only after both show zero
references, then contain the accounts; or **B**, remove the old key without
re-sealing and restart every instance so the affected factors fail closed,
accepting that holders without a Recovery Code are locked out (#2309).
Branch A preserves the seed even after key removal; branch B must be chosen
before any re-seal. Neither branch observes the 365-day hold for a compromised
key. Treat factors restored from older backups under that compromised
key as invalid; do not restore the key to make them readable. Factor
invalidation tooling is still absent (#2309, #666).

## Failure matrix

| Condition                                  | Expected behavior                                           |
| ------------------------------------------ | ----------------------------------------------------------- |
| Missing Agent file before startup          | Production refuses to start                                 |
| Malformed or incomplete bundle             | Production refuses to start with a safe configuration error |
| Vault unavailable after snapshot load      | Current process keeps its in-memory snapshot                |
| Local explicit `env` source                | Allowed in development/test only                            |
| Root or non-expiring root-derived identity | Forbidden for AIHUB runtime                                 |

## Manual smoke test

Run only from a Vault CLI session authenticated as the generated non-root
AppRole. It reads required data paths, checks exact read-only capabilities, and
confirms unrelated paths and metadata are denied without printing values:

```powershell
$env:AIHUB_VAULT_SMOKE_ALLOW = 'true'
$env:AIHUB_VAULT_SMOKE_AUTH_METHOD = 'approle'
$env:AIHUB_VAULT_ENVIRONMENT = 'production'
bun run vault:smoke
```

## Login visibility

The runtime AppRole requires both the role ID and a Secret ID. A container that
shares the host's Docker gateway has the role ID and the source address but not
the Secret ID file, so its login fails. A per-role quota refuses a burst of
12 logins per minute with a one-minute block; the audit device makes a single
failed attempt visible too. After each Agent restart and
on the daily operator pass, filter failed `aihub-*` AppRole logins from the file
audit device (the [Vault bootstrap](../../ops/vault/README.md#login-visibility)
has the query). An Agent with both files does not fail a login on restart; any
failed runtime login is an attempt to investigate, not noise to ignore. This is
an operator-run detection rule, not a Prometheus alert: Vault audit records are
not shipped to Loki today, so the catalog entry stays unrouted until that
prerequisite exists.

## Shared-host rehearsal

ADR-0171 requires host evidence before #431 closes. Run this drill after the new
credentials are installed, then record the UTC time, the Vault-observed source
address and the outcome in the issue:

1. From a container on the shared host network that is not Vault Agent, attempt
   an AppRole login for the runtime role with invented credentials, then a
   `kv get` of a production bundle path. Both must be refused.
2. Repeat the login with the real role ID and an arbitrary wrong Secret ID. It
   must be refused too, showing that the shared gateway address plus the role ID
   is not enough.
3. Confirm Vault Agent still authenticates and renders. Do not print any
   credential or rendered value, and remove any throwaway credential copy.
