# Sandbox provisioning

How to provision the demo organization used by `POST /v1/sandbox/assertions`, issue and revoke tester keys, and rotate the demo signing key. The mint route itself is described in [`../integration-guide.md`].

## Sandbox data and limits

Organization, API-key, and identity-configuration records live in the
production control-plane database. The Sandbox application reads those records
through the restricted `sandbox_control_plane_read_url` Vault connection.
Sandbox allowance policy, usage, idempotency records, and monthly dispatch
reservations live in the Sandbox runtime database `aihub_sandbox`; Sandbox cache and
pacing state live on its own Redis, `redis-sandbox` (ADR-0244, ADR-0245).

Customer keys created through the customer-facing key-creation path are bound to
one public environment (Sandbox or Production) and issued under that
environment's display prefix (`aihub_sandbox_` or `aihub_prod_`). Keys issued
before this rule keep the shared
`aihub_sk_` prefix and remain valid in every environment their stored
`allowed_environments` lists; the prefix is a recognition aid and never
authorizes anything. A Sandbox key may carry `writing.grade`,
`writing.exercise`, `writing.progress`, and/or `speaking.grade`. The public Writing and Speaking demos accept a key
only when it carries the selected skill's scope, its stored environment matches
the page's selection, and the Organization has no active Identity
Configuration. These live demo requests use the customer's Organization and its
normal Sandbox allowance, not the AIHUB demo Organization's key. The
key-validation call does not dispatch a grade and reserves nothing; each grading
request authenticates the key again. This boundary is recorded in
[ADR-0094](../adr/0094-sandbox-demo-key-admission.md) and
[ADR-0095](../adr/0095-demo-environments-and-sandbox-allowance-policy.md).

Each customer Organization gets at most 5 dispatches per UTC month from the
persisted default; the entire Sandbox environment shares a 500-dispatch monthly
ceiling. Every key, client, and Writing/Speaking skill for one Organization
draws from the same allowance. Normal pacing is five requests per minute per
key, one in-flight request per Organization, and ten across Sandbox. These are
request-count ceilings, not a USD cost guarantee.

The creating User Account shares a 10-dispatch monthly cap across its self-serve
Organizations. An explicit `sandbox_standing` Operator grant selects the
100-dispatch standing pool within the 500 total and bypasses the account cap.
The customer pool has 400 dispatches. Existing operator-provisioned Organizations
without a creator require this explicit grant. Before deploying this admission
change, add `SELECT (created_by_user_account_id)` on `organizations` to the
restricted reader using the grant in [deploy-vps.md](deploy-vps.md). Complete the
Sandbox dispatcher rollout before relying on the reserve.

The 500-dispatch ceiling preserves ADR-0095's approved pilot allowance and the
existing AI Service load envelope. Raising it requires a capacity review against
#273 and #327 and the lock review threshold in
[ADR-0222](../adr/0222-sandbox-dispatch-budget-creator-account-cap.md). The runtime
budget and concurrency settings are listed in the
[observability runbook](aihub-observability.md#sandbox-dispatch-budget).

## Sandbox trial pilot

The public trial starts disabled. To enable it after the release checks in
[ADR-0205](../adr/0205-issue-restricted-sandbox-api-trial-keys.md), provision a
dedicated active Organization with the Writing entitlement and Declared User
ID mode. Keep it outside the Sandbox assertion-mint allowlist. Apply the schema
migrations and the restricted reader grant before switching either tier to the
new release.

Deploy the matching Customer Web BFF with the provisioned Web Session client
secret. Both sides derive the issuance-only credential from that secret. The
ingress must overwrite `X-Real-IP` before forwarding Customer Web traffic.

Set `AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID` and
`AIHUB_SANDBOX_TRIAL_APPROVED_MONTH` (UTC `YYYY-MM`) consistently in the two
tiers. Set the Sandbox Organization override for that month to the approved
allowance, at most 50. The dispatch gate applies the lower of the effective
Organization allowance, the trial ceiling across trial Organizations, and
the shared Sandbox ceiling. Approval expires at UTC month
rollover. Remove the approval or suspend the trial Organization to pause new
issuance and grading admission.

Before rolling either tier back, disable issuance. Stored trial keys carry
only `trial.restricted` and the previous grader cannot authorize them for
Writing. Use `aihub_sandbox_trial_issuance_total` and
`aihub_sandbox_trial_reservations_total` for issuance and reservation outcomes.
Durable reservations show consumption after pre-dispatch releases.

## Sandbox dispatch allowance

The allowance is durable policy in the Sandbox runtime database, not code. Run
these SQL examples against `aihub_sandbox` (the sandbox `DATABASE_URL`), not the
production control-plane database:

| Table                         | Holds                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `sandbox_allowance_defaults`  | The default allowance per UTC month. The effective default for a month is the **latest row at or before it**. |
| `sandbox_allowance_overrides` | One Organization's **total** allowance for one specific UTC month, replacing the default for that month.      |

Migration `0037_sandbox_allowance_policy` derives two rows from the moment it
runs: the current UTC month at `25` (the allowance already in effect) and the
next UTC month at `5`. That is what makes the new default of five begin in the
month after deployment while the deployment month keeps what it had. An
allowance an operator already set for either month is left alone. Consumption
lives in `sandbox_dispatch_reservations` and is never touched by these tables,
so deployment and restart preserve it.

The migration cannot see an Organization's own configured
`monthly_request_quota`, which lives in the production control-plane database.
The AIHUB demo Organization used to be capped by that quota (or, with none, only
by the shared ceiling of 500); the durable policy now applies the same default
to every Organization. The migration and the new application version arrive in
one release, and the policy is read on every request, so an override inserted
**right after the migration step** takes effect with no restart. Until it
exists the demo Organization is held to the 25 default, which fails
conservative: it never admits more than before. Read the quota from the
control-plane database. The effective allowance it had is the lower of that
quota and the shared ceiling of 500 (a `NULL` quota means 500), so use that
value as the override:

```sql
-- production control-plane database
SELECT id, monthly_request_quota FROM organizations WHERE id = 'org_...';
```

```sql
BEGIN;
SELECT pg_advisory_xact_lock(
  182,
  extract(year FROM (now() AT TIME ZONE 'UTC'))::integer * 100
    + extract(month FROM (now() AT TIME ZONE 'UTC'))::integer
);

INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
VALUES ('org_...',
        date_trunc('month', now() AT TIME ZONE 'UTC')::date,
        500) -- LEAST(quota read above, 500); 500 when the quota is NULL
ON CONFLICT (organization_id, month_start) DO UPDATE SET allowance = EXCLUDED.allowance;
COMMIT;
```

**Change the persisted default.** Insert a row for the month you want to change:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(
  182,
  extract(year FROM DATE '2026-12-01')::integer * 100
    + extract(month FROM DATE '2026-12-01')::integer
);

INSERT INTO sandbox_allowance_defaults (month_start, allowance)
VALUES (DATE '2026-12-01', 5)
ON CONFLICT (month_start) DO UPDATE SET allowance = EXCLUDED.allowance;
COMMIT;
```

**Set a month-specific Organization override.** It replaces the default for that
month, does not reset consumption, and expires with the month:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(
  182,
  extract(year FROM DATE '2026-11-01')::integer * 100
    + extract(month FROM DATE '2026-11-01')::integer
);

INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
VALUES ('org_...', DATE '2026-11-01', 50)
ON CONFLICT (organization_id, month_start) DO UPDATE SET allowance = EXCLUDED.allowance;
COMMIT;
```

**Verify the effective month and allowance.** Every month boundary is UTC; there
is no local-time input anywhere in this path.

```sql
SELECT date_trunc('month', now() AT TIME ZONE 'UTC')::date AS effective_month,
       (SELECT allowance FROM sandbox_allowance_defaults d
         WHERE d.month_start <= date_trunc('month', now() AT TIME ZONE 'UTC')::date
         ORDER BY d.month_start DESC LIMIT 1) AS default_allowance,
       (SELECT allowance FROM sandbox_allowance_overrides o
         WHERE o.organization_id = 'org_...' AND o.month_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date)
         AS organization_override;

SELECT status, count(*)
  FROM sandbox_dispatch_reservations
 WHERE organization_id = 'org_...' AND month_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date
 GROUP BY status;
```

Raising an allowance admits only the remaining difference. Lowering one below
what is already consumed blocks further dispatches until the next effective
allowance permits them. If either table cannot be read, grading fails closed
with no dispatch and no permissive default is substituted.

The demo mint route stays restricted to the Organization IDs configured in
`AIHUB_SANDBOX_ORG_IDS`. Until its Organization, identity configuration, and
signing material exist, that route answers `404` and the rest of the gateway is
unaffected.

Provision Organization, API-key, and identity-configuration records through
the production control plane. The commands below use the Production database
for `org:create`, `identity:set`, `key:create`, and `key:revoke`; each requires
`--target production`. Usage and quota tools continue to use `DATABASE_URL`,
which should point to `aihub_sandbox` for Sandbox usage. The CLI reports the
database host, name, deployment, and selected connection source before a
mutation. It refuses control-plane writes when the connected database resolves
to Sandbox. Sandbox authentication reads the key record directly on each
request, so revocation and suspension apply on the next request.

Open the [operator workstation Postgres tunnel](deploy-vps.md#operator-workstation-postgres-tunnel),
then prompt for the Production URL in a workstation shell. The prompt hides the
URL; the helper passes it only to each CLI child process, so it is not saved in
shell history or exported into the interactive shell:

```sh
read -r -s -p 'Production control-plane database URL: ' control_plane_url
printf '\n'
operator_cli() {
  CONTROL_PLANE_DATABASE_URL="$control_plane_url" bun run cli "$@"
}
```

Run a preview first. After verifying the printed database target and intended
change, repeat the same command without `--dry-run true` to write it.

## Environment and organization boundaries

Sandbox runs as its own `sandbox` environment and hostname. Configure
`AIHUB_SANDBOX_HOST` before testing. A key is bound to its Organization and
allowed environment; the hostname check adds a second boundary at ingress.

## 1. Generate the signing key pair

Run this on a workstation. Register the public half and store the private half
in Vault's `sandbox-assertion` bundle.

```bash
node -e '
import("jose").then(async ({ generateKeyPair, exportJWK, exportPKCS8 }) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = "sandbox-" + new Date().toISOString().slice(0, 7);
  require("fs").writeFileSync("sandbox-private.pem", await exportPKCS8(privateKey));
  require("fs").writeFileSync(
    "sandbox-jwks.json",
    JSON.stringify({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }, null, 2),
  );
  console.log("kid:", kid);
});'
```

The private key is not distributed to testers — the whole point of the mint
endpoint is that nobody needs to hold it. Do not put it in a deployment env
file or pass it to an operator command.

## 2. Create the organization

```bash
operator_cli org:create \
  --name "AIHUB Sandbox" \
  --entitlements writing,speaking \
  --rate-limit-rpm 60 \
  --max-concurrent 3 \
  --monthly-quota 500 \
  --hard-stop true \
  --target production --dry-run true
```

Prints the new `org_...` id. Keep it; the remaining steps need it.

Quota, rate limit, and concurrency live on the **organization**, not on individual keys. That is what makes per-person keys safe to hand out: they share one budget, so ten testers cannot multiply the spend by ten.

| Setting            | Value | Why                                                                                                                                                                                                                                                                                                                |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--monthly-quota`  | 500   | A month of ordinary manual testing, well under anything that would matter on an invoice. Raise deliberately, with a reason recorded here.                                                                                                                                                                          |
| `--hard-stop true` | on    | The quota refuses requests past the ceiling either way. The hard stop decides what happens when the quota counter cannot be read: on, requests are refused; off, they pass and are recorded as `quota_unverified` (ADR-0018). A sandbox is exactly where failing closed belongs: nothing depends on it staying up. |
| `--rate-limit-rpm` | 60    | One request per second is beyond what hand-testing needs and low enough that a runaway script is noticed rather than absorbed.                                                                                                                                                                                     |
| `--max-concurrent` | 3     | Speaking grading holds a connection for seconds at a time; three is enough to compare results side by side.                                                                                                                                                                                                        |

`--entitlements` must list every service testers need. A scope on a key is filtered by the organization's entitlements, so `speaking.grade` on a key of an organization without the `speaking` entitlement does nothing.

## 3. Register the public key

```bash
operator_cli identity:set \
  --org org_... \
  --actor <your-username> \
  --issuer https://sandbox.aihubproduction.com \
  --public-keys-file ./sandbox-jwks.json \
  --allowed-algorithms RS256 \
  --max-assertion-ttl-seconds 3600 \
  --target production --dry-run true
```

`--actor` must name your active AIHUB User Account. Set and disable operations record `organization.identity_config_set` with `self_declared_operator` provenance. `REDIS_URL` must reach the Production identity cache: success is reported only after the durable cache-version bump and cache invalidation. If invalidation fails after the write commits, an unconditional repeat of the same command clears it without recording a duplicate event. Add `--expect-revision <positive-integer>` to refuse a stale configuration without changing state or clearing its cache. After a purge failure, a repeat carrying `--expect-revision` is refused as stale only when the committed command changed the configuration; an unchanged save keeps its revision, so the identical repeat passes and retries the purge. Read the current revision in the Production control plane and retry with it:

````sh
psql "$control_plane_url" -tAc \
  "SELECT revision FROM organization_identity_configs WHERE organization_id = 'org_...'"
``` To disable without releasing the issuer, use `identity:set --org org_... --actor <your-username> --status disabled` with the same target confirmation.

The issuer is a URL, not a fetched endpoint: registering the key set inline means AIHUB never makes an outbound JWKS request for this organization, so the sandbox stays off that path entirely. The URL still has to be unique across organizations and stable, because it is what binds a minted token to this organization.

`--max-assertion-ttl-seconds 3600` is the maximum the CLI accepts. It applies to this organization alone; production tenants keep their own, lower value. A tester gets an hour per token instead of five minutes, with no code change.

**`identity:set` replaces the whole key set.** To add a second signing key later, write a file containing _both_ keys and pass that. Passing a file with only the new key silently retires the old one, and every assertion signed with it stops verifying. Operators can release a squatted issuer with `identity:release --org <id> --actor <username>`; this disables signed-assertion verification for that Organization and records the release in its audit trail.

## 4. Configure the gateway

Configure the dedicated demo organization allowlist on the Sandbox app only;
the production Compose file supplies it to `app-sandbox` and its standby slot.
The private signing key and key id are stored in Vault's `sandbox-assertion`
bundle. The Sandbox runtime connection loader reads that bundle and places the
values in the app process; do not put them in a deployment env file or pass
them to an operator command.

**Superseded.** This paragraph described the state before #351. Each Runtime
tier now has its own Agent, AppRole and rendered directory, and the Production
policy cannot read Sandbox paths (ADR-0244). For the current realm and the
Sandbox Web Session client-secret cutover, see
[Provision Sandbox Vault data](deploy-vps.md#provision-sandbox-vault-data).

The allowlist and signing bundle are both required. An allowlist without a key
would accept a request and then fail to sign it, so the route stays closed until
the set is complete. The mint route is available only through the Sandbox host
on a Sandbox runtime, and the API key is capped at 5 requests per minute.

For the audience cutover, keep the demo API key Sandbox-only. Deploy the new
Sandbox code and drain old Sandbox instances before serving mint or grading
traffic; old verifiers accept only the `aihub` audience and fail closed on the
new `aihub:sandbox` audience. After the last old Sandbox instance stops, wait
61 minutes (the 1-hour assertion lifetime plus 60 seconds of verifier clock
skew) before deploying the new verifier to Production. That lets legacy
Sandbox assertions using `aihub` expire before the Production verifier relies
on the audience boundary while continuing to accept customer assertions.

Restart, then confirm:

```bash
curl -sS -X POST https://<sandbox host>/v1/sandbox/assertions \
  -H "X-API-Key: $SANDBOX_KEY" -H 'Content-Type: application/json' \
  -d '{"user_id":"student_456"}'
````

## 5. Issue a key per person

```bash
operator_cli key:create \
  --org org_... \
  --actor <your-username> \
  --name "Minh — manual testing" \
  --scopes speaking.grade,writing.grade \
  --envs sandbox \
  --target production --dry-run true
```

`--actor` is the username of your own active AIHUB User Account. The issuance is recorded in the Organization Audit Trail with you as the actor, and the command refuses, exit code 2, an actor that is not an active account. The raw key is printed **once** and never stored. Send it to that person directly, not to a group channel.

The CLI reports `actor identity source: self-declared via --actor` in its
pre-write diagnostic. The Organization Audit Event also stores
`actor_source: self_declared_operator` beside the linked active AIHUB account.
This records provenance; it does not authenticate the person running the CLI
([ADR-0145](../adr/0145-operator-dry-runs-and-actor-provenance.md)).

One key per person, named after them. A shared key cannot be revoked without disrupting everyone, and the `apiKeyId` in the mint audit line and in `usage_records` is only useful if it identifies someone.

For a public demo key, use only `writing.grade`, `speaking.grade`, or both;
keep `--envs sandbox`, and provide the key directly to its holder.
The key is issued as `aihub_sandbox_…` because it is bound to one environment.
`/demo/scoring` requires `writing.grade`; `/demo/speaking` requires
`speaking.grade`. The demo refuses Organizations with active Identity
Configuration because it cannot collect an assertion signed by that
Organization. `--envs` is required and takes exactly one environment: the
command refuses to issue a key without it, and refuses a list, because every
newly issued key is bound to one environment. Only keys issued before ADR-0095
keep the shared `aihub_sk_` prefix.

To revoke:

```bash
operator_cli key:revoke --key ak_... --actor <your-username> \
  --target production --dry-run true
```

Revocation is recorded in the Organization Audit Trail the same way, and repeating it records nothing more. This also purges the Redis cache entry, so revocation is immediate rather than waiting out the 60-second identity cache.

After reviewing the preview, repeat the command without `--dry-run true` to
apply it. For `key:create`, the write-enabled command prints the raw key once;
the preview does not issue a key. After the operator work, clear the in-memory
URL and helper:

```bash
unset -f operator_cli
unset control_plane_url
```

## 6. Rotating the sandbox signing key

Sandbox rotation is self-contained: it touches no production signing material and needs no coordination with the AI services, which never see these tokens.

1. Generate a new pair (step 1) with a new `kid`.
2. Write a key set containing **both** the old and new public keys, and `identity:set` it.
3. Switch the Sandbox Vault Agent `sandbox-assertion` bundle to the new key and
   id, and restart the Sandbox app.
4. Wait out the assertion lifetime configured in step 3 so tokens signed with the old key have expired.
5. `identity:set` again with only the new public key.

Between steps 2 and 5 the key set holds two keys. Every assertion must then carry a `kid` in its header, because key selection requires exactly one match and two candidates without a `kid` resolve to none. The mint endpoint always sets one; a hand-rolled signer must too.

If the private key is believed to be exposed, do steps 1–3 immediately and step 5 straight after, accepting that assertions minted in the last hour stop working. Nothing outside the sandbox is affected.

## Sandbox keys on the Production hostname

On `https://api.aihubproduction.com`, nginx sends a request whose `X-API-Key`
starts with `aihub_sandbox_` to the Sandbox container, with
`sandbox.aihubproduction.com` as its host
([ADR-0277](../adr/0277-one-public-api-hostname-with-tier-selected-by-key-prefix.md)).
Everything else goes to Production, including `aihub_sk_` keys and requests
without a key. The prefix never authorizes: Sandbox still verifies the key.

The routing lives in `ops/nginx/aihub-api.conf`. The blue-green script keeps its
Sandbox line only while a Sandbox policy is live, so with Sandbox disabled those
keys reach Production and are refused there. A Production rollback to a release
from before the routing does the same until the next deploy. The Sandbox gates
cover this traffic too
([details](container-watchdog.md#sandbox-keys-on-the-production-hostname)).

After a deploy, prove the routing with each bare prefix, which is not a key. The
route calls no AI service:

```bash
for prefix in aihub_sandbox_ aihub_prod_; do
  curl -s -o /dev/null -w "$prefix %{http_code}\n" -X POST \
    -H 'content-type: application/json' -d '{}' -H "X-API-Key: $prefix" \
    https://api.aihubproduction.com/v1/sandbox/assertions
done
```

`aihub_sandbox_` must answer `401`: Sandbox received the request and refused the
key. `aihub_prod_` must answer `404`: the route does not exist in Production. A
`404` for both means Sandbox keys are not routed.

## Writing practice session routing

### Cutover from allowlist-only routing

1. Pause client traffic to the Sandbox practice-session route and verify that
   both slots have finished their outstanding work. Freeze the pilot allowlist
   during the cutover. Ask the Writing team and pilot owners to account for
   existing sessions. The previous AIHUB idempotency rows cannot identify their
   upstream.
2. Apply migration `0083_writing_practice_session_routing` through the normal
   Sandbox release process. For any session to preserve, verify the stored
   exercise and its upstream with Writing before inserting its assignment. Use
   the provider `session_id` from that evidence as `session_key`, the resolved
   `organization_id` and `end_user_id`, and `use_dev = true` for Writing Dev.
   An existing assignment must agree with that evidence. Resolve or hold the
   cutover for affected non-QA callers whose upstream is still unknown.
3. For QA sessions with unknown upstream, have QA confirm that the old UUIDs
   have been discarded and queued retries have stopped. When every serving
   Sandbox slot honors assignments, let QA start a new session with a fresh
   UUID and `Idempotency-Key`. Reopen the same exercise with another key and
   verify it returns the same exercise. If a verified legacy session was
   preserved, reopen it with a fresh key and verify its stored exercise too.
   Reopen general traffic after these checks pass.

Keep `AIHUB_SANDBOX_WRITING_PRACTICE_URL` and the authorized Dev credential
configured when removing the final Organization from the pilot allowlist if
existing Dev sessions should remain usable.

The blue-green script enforces the rollback boundary (#2208). Whenever it
points the Sandbox edge at a slot whose image lacks migration
`0083_writing_practice_session_routing`, or whose image it cannot inspect, it
rewrites the `/v2/ielts/writing/practice-sessions/` location into a managed
block. The block goes into the same nginx reload that switches the slot. The
route then answers `503 AI_SERVICE_UNAVAILABLE` with
`X-AIHUB-Edge-Block: writing-practice-session` and never proxies. This applies
to automatic recovery after a failed cutover or drain, and to manual rollback.
The script changes only the nginx policy. Stored assignments and the Dev pause
state stay in PostgreSQL across the rollback.
The same reload blocks the route for Sandbox keys on the Production hostname
([details](container-watchdog.md#sandbox-keys-on-the-production-hostname)).
After the reload the script probes the route on both hostnames. If the block
is not proven, an automatic recovery fails with
`practice-session block not verified on sandbox`, and a manual rollback returns
to the release that was serving. Either way, block the route through the
[managed nginx procedure](deploy-vps.md#managed-nginx-configuration) before
traffic reaches the older image.

The route reopens when an assignment-aware release serves Sandbox again from
the synced template or from its own retained policy. If the script warns that
a compatible slot's policy still keeps the block, restore the location from
`ops/nginx/sandbox.conf` through the same procedure. The next deploy or route
change then removes the matching gate from the Production policy.

### Pause and resume Writing Dev

From the operator environment for the active Sandbox release, run these
commands with the direct Sandbox runtime `DATABASE_URL`. The CLI checks the
database target. Run control actions one at a time.

```bash
bun run cli writing:practice-dev-pause --target sandbox
bun run cli writing:practice-dev-resume --target sandbox
```

Pause closes admission immediately and reports success after admitted HTTP
attempts settle. If the command times out, the pause remains set. Retry the
pause after outstanding work settles. A crash or lost cleanup can leave an
attempt record behind. If a repeated pause still times out, stop every
Sandbox app process that could have admitted Dev work and confirm they have
exited before removing stale rows from `writing_practice_dev_attempts` in the
Sandbox database. Keep the control row paused. Restart the compatible slots,
run pause again, and verify that a previously Dev-assigned UUID with a fresh
key receives `409 WRITING_SESSION_RESTART_REQUIRED` without a Dev call.
