# Incident response

How AIHUB declares, handles, communicates, and learns from an incident. Sized
for one responder running a B2B API that customers integrate against (#293).

Alerts tell someone that something is wrong ([alert catalog](alert-catalog.md),
[observability](aihub-observability.md)). This document says what happens next.

## Who responds, and when

| Role             | Who                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------- |
| Responder        | The repository maintainer, @lengocanh2005it. Receives every alert in the catalog (#291). |
| Backup responder | **None named.** See [Escalation](#escalation).                                           |
| Incident lead    | The responder, unless they hand the role to someone else in the incident record.         |

**Hours:** Monday to Friday, 09:00 to 18:00 Vietnam time (UTC+7), excluding
Vietnamese public holidays. Outside these hours response is **best effort**:
critical alerts still page the responder's phone, but no response time is
promised. The [integration guide](../integration-guide.md#10-getting-help)
tells customers the same thing; change both together.

Inside working hours the targets are:

| Severity | Acknowledge      | First customer message |
| -------- | ---------------- | ---------------------- |
| SEV1     | 30 minutes       | 1 hour                 |
| SEV2     | 2 hours          | 4 hours                |
| SEV3     | next working day | none required          |

### Escalation

There is no backup responder yet, so an unanswered page is not escalated to
anyone. The owners of shared components below are not on call for AIHUB; they
are contacted, not paged. Naming a backup and an escalation rule is #830.

### Contact sheet

Contact details are kept in the responder's password manager, not in this
public repository. The sheet there must hold one reachable route for each row.

| Party                                             | Why you would call them                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| Responder, backup responder                       | Incident lead                                                          |
| Shared Postgres cluster owner                     | Database down, credential suspected (#298)                             |
| Redis and monitoring host operator                | Redis down, alerting down (#348, [register](shared-infrastructure.md)) |
| Object storage (SeaweedFS) operator               | Uploads or charts failing, credential suspected (#350)                 |
| VPS provider support and the control-panel holder | Host unreachable, VM stopped from outside, disk snapshot (#381)        |
| AI Writing team                                   | Writing grading failing or returning contract violations               |
| AI Speaking team                                  | Speaking grading failing                                               |
| Legal counsel                                     | Suspected personal-data breach (#380)                                  |

## What counts as an incident

Declare an incident for any of these. A fast burn-rate alert from the
[SLO document](slo.md) is one of them.

- A critical alert from the catalog, or `AIHUBEdgeProbeFailed`.
- Grading or authentication fails for customers: repeated 5xx on one operation,
  or one customer reports a failure that reproduces.
- A release gate fails after deploy and rollback does not restore it.
- A scheduled job that protects data (backup, quota reconcile, usage prune)
  has failed for longer than its window.
- **Any suspected exposure of data or credentials**, however small.

Declaring and then closing as "not an incident" is cheap. Not declaring is how
the 2026-10-17 reboot went ten hours without a severity.

## Severity

| Level | Meaning                                                                                                          | Examples                                                                                                     |
| ----- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| SEV1  | Production is down or wrong for most customers, data is lost, **or a security or privacy exposure is suspected** | Edge probe failing, every grading call 5xx, leaked API key, database credential used from an unknown address |
| SEV2  | One operation, one tier, or one Organization is failing; or a protection is gone with no customer impact yet     | AI Speaking 500s, Sandbox down, backups failing, Vault sealed                                                |
| SEV3  | Degraded with a workaround, or internal only                                                                     | Deploys blocked, slow responses within timeouts, one job late                                                |

A suspected security or privacy exposure is **always SEV1** until it is shown
not to be one. Raise severity freely; lower it only with a reason in the
incident record.

## Checklist

Work top to bottom. Write each step's time into the [incident record](#incident-record).

1. **Declare.** Open a private incident record (see below) and note detection
   time, how it was detected, and a first severity.
2. **Assign one person in charge.** Normally the responder. That person decides;
   everyone else reports to them.
3. **Preserve evidence** if the incident may be a compromise, or if the cause is
   unknown and a restart or redeploy is about to replace a container.
   See [Preserve evidence](#preserve-evidence). Skip only for a known bad release.
4. **Mitigate.**
   - Check the deployed state first: `ops/status.sh` as described in
     [Checking deployed state](deploy-vps.md#checking-deployed-state).
   - Release-caused: pause CD and roll back with the
     [rollback runbook](deploy-vps.md#rollback) (#289).
   - AI Service-caused: confirm provider-independent health and authentication
     first; a provider outage is not a reason to roll back AIHUB. Contact the
     AI Service team.
   - Suspected compromise: use the [containment levers](#containment-levers).
5. **Communicate.** Send the first [customer message](#customer-messages) to the
   affected Organizations within the target for the severity, then update at
   every stage change and at least every 2 hours while SEV1 is open.
6. **Verify recovery at the user boundary.** Not "the container is healthy":
   the edge probe answers, an authenticated grading call returns `200` through
   the public hostname, and the error log lines have stopped (`ops/status.sh`
   `errors=` count). For a customer-reported failure, ask the customer to retry.
7. **Close.** Send the "resolved" message, write the closing time and impact
   into the record, and schedule the postmortem: within 5 working days for
   SEV1 and SEV2, optional for SEV3.

## Preserve evidence

Container logs are deleted with the container, and the containers use
`restart: unless-stopped`, so a crash loop or a deploy destroys evidence on its
own. Before any restart, redeploy, or rollback when a compromise is suspected
or the cause is unknown, do these in order (about 10 minutes):

1. **Pause CD** (`gh workflow disable cd.yml`) so the next merge does not
   replace the containers.
2. **Copy app logs off the host** to the responder's workstation, for the
   affected tier and any relevant rotated generations:

   ```sh
   ssh <user>@<host> 'zgrep -h . /var/log/aihub-app-production.log*' > incident-<date>-production.log
   ssh <user>@<host> 'zgrep -h . /var/log/aihub-app-sandbox.log*' > incident-<date>-sandbox.log
   ```

   These files are `syslog:adm` mode `0640`. For an app container that still
   uses the legacy `json-file` driver, collect its output with `docker logs`;
   `docker logs` is not available for the syslog-backed services. Also copy
   recent `deploy-logs/` snapshots if the incident spans the cutover
   ([Checking deployed state](deploy-vps.md#checking-deployed-state)).

3. **Record container state:** the output of `ops/status.sh` and
   `docker inspect` for each affected container (start time, restart count,
   image digest).
4. **Disk snapshot** through the VPS provider's control panel, if the
   control-panel holder is reachable and a host compromise is suspected.
5. Store the copies in the private incident folder, never in a GitHub issue,
   chat, or this repository. They contain request IPs and are personal data
   (#287); delete them when the postmortem closes unless legal counsel says
   otherwise.

## Containment levers

For a suspected compromise. Commands run in the environment's app container
through the operator CLI, as the scheduled jobs in
[Scheduled operator jobs](deploy-vps.md#scheduled-operator-jobs) do:
`sudo -n docker compose --env-file .env.production -f docker-compose.production.yml exec -T app node scripts/runtime/runtime-entrypoint.mjs scripts/cli/cli.mjs <command> ...`
(use `--profile sandbox` and `app-sandbox` for Sandbox).

| What leaked or is abused             | Lever                                                                                                                       | Effect and time                                                                                                                                                                                                     | Run against Sandbox |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| One customer API key                 | `key:revoke --key <id> --actor <you>`                                                                                       | Key refused at once; cache entry purged. Audited (ADR-0044)                                                                                                                                                         | Not recorded        |
| One Organization                     | `org:suspend --org <id> --actor <you>`; undo with `org:restore`                                                             | Every key of the Organization refused within 60 s; in-flight requests finish. Audited                                                                                                                               | Not recorded        |
| One customer signing key (JWKS)      | `identity:set --org <id> --actor <you> --public-keys-file <verified-jwks.json> --expect-revision <rev> --target production` | Keeps signed mode with an independently verified inline key set and no IdP request. See below. Audited                                                                                                              | No                  |
| A reported Writing Task 1 chart      | `writing:chart-revoke --url <public-url> --actor <you>`                                                                     | Origin object deleted; edge result reported separately ([runbook](deploy-vps.md#responding-to-reported-writing-task-1-charts))                                                                                      | Yes, 2026-10-19     |
| A bad release                        | [Rollback](deploy-vps.md#rollback)                                                                                          | Previous image serving in minutes                                                                                                                                                                                   | Yes (#289)          |
| The whole deployment                 | `sudo -n docker compose ... stop` the active serving slot (and its Sandbox slot)                                            | Every request fails at the edge. Last resort                                                                                                                                                                        | No                  |
| One AIHUB User Account, its sessions | `user:disable --user <id-or-username> --actor <you>`; undo with `user:restore`                                              | Account disabled; all Refresh Sessions, Web Sessions, open Verification and Password Reset Tokens revoked at once. Audited (ADR-0158)                                                                               | Not recorded        |
| All sessions (key rotation, restore) | `session:revoke-all-refresh --actor <you>`                                                                                  | Every Refresh Session and Web Session for all accounts revoked. Used alongside User Access JWT key rotation (#365) to force re-authentication, and as the post-restore blanket reset (ADR-0263). Audited (ADR-0158) | Not recorded        |
| One grading operation                | **Missing** (#399)                                                                                                          | Needs a deploy today                                                                                                                                                                                                | No                  |
| Cached authorisation records         | **No immediate fleet-wide revocation lever** (#349, #348)                                                                   | A purge advances cache state; copies already used keep their bounded window. Never present a purge as fleet-wide revocation                                                                                         | No                  |
| User Access JWT signing key, JWKS    | **Missing as an emergency path** (#365)                                                                                     | Startup-only rotation                                                                                                                                                                                               | No                  |
| Runtime secrets (DB, Redis, storage) | **Missing** (#365, #298, #348, #350)                                                                                        | Shared with other applications; rotation needs their owners                                                                                                                                                         | No                  |
| The production host                  | VPS provider control panel (#381, #58)                                                                                      | Stop or snapshot the VM                                                                                                                                                                                             | No                  |

### After a database restore

A restore returns every table to its restore point, so sessions and one-time
credentials open in the restored database may already have been revoked or
consumed in the lost window (ADR-0263 decision 5). Before traffic reopens,
in this order:

1. Capture surviving quota counters (#2436 checklist).
2. `session:revoke-all-refresh --actor <you>` — every Refresh Token and Web
   Session is revoked.
3. `token:invalidate-all --actor <you>` — every outstanding password-reset,
   email-verification and invitation token is invalidated.
4. `identity:cache-purge --actor <you>` — Redis API-key (positive, miss,
   tombstone) and JWKS identity-cache entries are dropped; quota, rate and
   BullMQ keys survive. Process-local caches go with the restarted processes.
5. Keep traffic closed for at least 960 s after the last token issuer
   stopped: User Access JWTs live 900 s with 60 s clock skew, and the signing
   key is not rotated.

### Withdraw a customer signing key when the identity provider is unavailable

This is the narrow containment for one Organization's compromised or retired
JWKS key. It keeps the Organization active in signed mode and makes no request
to the customer's identity provider. It requires trusted replacement public keys
obtained through a channel independent of the suspected identity provider, the
Production control plane, and the Production identity Redis.

1. Read the current `revision` from the durable configuration: the `ETag` from
   the Organization owner's `GET .../identity-config`, or a read-only query
   against the control-plane `organization_identity_configs` row. Read the
   current issuer, allowed algorithms, maximum assertion lifetime, and status
   at the same time; the replacement preserves them unless you intend a change.
2. Preview the replacement with the current policy and a revision
   precondition. Use the same wrapper as the other operator commands in this
   section:

   ```sh
   identity:set --org <org_id> --actor <you> \
     --issuer <current-issuer> \
     --public-keys-file <verified-jwks.json> \
     --allowed-algorithms <current-algorithms> \
     --max-assertion-ttl-seconds <current-ttl> \
     --status active \
     --expect-revision <current-revision> \
     --target production --dry-run true
   ```

3. Apply the same command without `--dry-run`. The inline key path keeps signed
   mode and does not fetch the remote source. `--expect-revision` refuses the
   write if the configuration changed since you read it; run no write if the
   preview fails.
4. Verify the durable result, not a cache delete: read the stored configuration
   and revision, and confirm the `organization.identity_config_set` audit event
   names the new key thumbprints. The command reports success only after the
   durable cache-version bump and invalidation.
5. If the write committed and the cache purge failed, the configuration is
   already saved. Re-read the stored configuration and its current revision
   before retrying. Repeat an unconditional command as-is to clear the
   cache; a command that used `--expect-revision` must carry the current
   revision instead, because an identical repeat after a changed save is
   refused as stale without purging, while an unchanged save kept its
   revision so the identical repeat still passes. Never roll back to the
   compromised key set automatically.
   Restore the remote JWKS source only as a separate change, after
   independently validating the replacement key set.

When no trusted replacement key set exists, `org:suspend --org <org_id>
--actor <you>` is the broad containment. Do not use disable or
`identity:release` as containment: disabling the identity configuration
switches the Organization to Declared User IDs, which permits unsigned
identities and is a downgrade, not a withdrawal.

Limits: an inline replacement does not retroactively cancel requests already
past the final configuration or admission check; they may finish. An
Organization suspension refuses new requests, but cached surfaces are bounded,
not instantly cleared. Until a replacement is durably visible, a key removed
from an unreachable remote source can still verify for at most its absolute
trust deadline (24 hours from the last successful fetch completion). A
cache-only purge is not immediate fleet-wide revocation.

Order for a leaked credential: preserve evidence, revoke or suspend, check the
usage records for what the credential did since the leak, then rotate anything
it could have read. The credential inventory is #365; who operates each shared
component is in the [shared infrastructure register](shared-infrastructure.md)
(#362).

## TOTP seed or MFA key exposure

**Re-sealing is not recovery:** it preserves the seed and therefore every OTP
an attacker can generate from it. Routine key rotation is in the
[Vault runbook](vault-runtime-secrets.md#mfa-keyring-rotation).

1. Preserve evidence first. Assess whether the actor obtained plaintext seeds,
   could invoke decryption in a running process, or had both the encryption key
   and factor ciphertext (including backups). Key-only access is not proof that
   a seed was read, and ciphertext-only access is not decryption capability;
   investigate their possible overlap rather than assuming either is harmless.
   Record affected key IDs, accounts, times, and access paths in the private
   incident record. Never copy keys, seeds, or ciphertext into logs or tickets.
2. Contain exposed host/Vault/database access with the component owners (#365).
   Do not remove the compromised MFA key while it is `current_key_id`: the
   keyring loader rejects a bundle whose current ID is absent, so every instance
   would refuse to start. Add a new independent 32-byte key, distribute it to
   every instance, and confirm from each `mfa_keyring_loaded` line that the old
   ID is still current and `loaded_key_ids` contains both. Then switch
   `current_key_id` to the new key and restart every instance. Confirm the new
   current ID on all of them, then capture the affected accounts from each tier's database
   with a read-only query, because re-sealing overwrites the key reference the
   query matches. The table and columns are `user_mfa_factors.user_account_id`
   and `user_mfa_factors.secret_key_id`:

   ```sql
   SELECT user_account_id, status
   FROM user_mfa_factors
   WHERE secret_key_id = '<compromised-key-id>'
   ORDER BY user_account_id;
   ```

   Run it against the Production (`aihub`) and Sandbox (`aihub_sandbox`)
   databases and keep the result in the private incident record as sensitive
   data. `mfa:key-status` reports only counts and cannot recover this list after
   a re-seal. Before any re-seal, choose exactly one of these mutually exclusive
   branches:

   - **A. Preserve MFA access, then contain.** Run `mfa:reseal` in both tiers
     to move factors off the compromised key. This keeps holders signed in
     and preserves TOTP access until account containment in step 3. Re-sealing
     preserves each seed: a stolen seed still generates accepted OTPs even
     after the old key is removed. The old key is safe to remove only after
     the new current ID is confirmed on every instance and `mfa:key-status`
     confirms zero references in both tiers. Remove it, restart every instance,
     and proceed to step 3; removal does not invalidate the re-sealed seeds.
   - **B. Stop affected TOTP sign-ins immediately.** Do not run `mfa:reseal`.
     Once the new current ID is confirmed on every instance and the affected
     accounts are captured, the old key is safe to remove if the incident lead
     accepts the resulting lockout. Remove it without re-sealing and restart
     every instance. The affected factors then answer retryable HTTP `503`
     (`AUTH_MFA_UNAVAILABLE`) on TOTP sign-in, so those seeds can no longer
     complete sign-in. A holder without an unused Recovery Code cannot obtain
     a session to remove the factor; there is no operator invalidation command
     yet (#2309). Key removal does not revoke existing sessions; continue to
     step 3 for account containment.

   In either branch, treat factors restored from a backup under the compromised
   key as invalid; never reload it to regain access. A missing key is not a
   durable invalidation marker.

3. Disable each affected account through the command available today:

   ```sh
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     exec -T <active production service> \
     node scripts/runtime/runtime-entrypoint.mjs scripts/cli/cli.mjs \
     user:disable --user <id-or-username> \
     --actor <active-operator-username> --target production
   ```

   Replace `<active production service>` with the service
   `scripts/ops/blue-green/blue-green-host.sh status` reports. `user:disable`
   is a control-plane command, so it targets the control-plane database, not a
   Sandbox runtime database. There is no equivalent containment command for
   Sandbox factors today: from a Sandbox container the command refuses unless
   `CONTROL_PLANE_DATABASE_URL` names the Production control plane, and even
   then it cannot reach the separate Sandbox user accounts or factors.
   This revokes that account's Refresh Sessions, Web Sessions, and open
   verification/reset tokens; it **does not remove its factor**. Broad
   `session:revoke-all-refresh --actor <active-operator-username> --target production`
   only ends Refresh Sessions, not all Web Sessions or factors. Coordinate User
   Access JWT key containment separately under #365; do not overstate a
   refresh-only revocation as complete containment.

4. There is no safe order that removes or replaces a factor while the account
   remains disabled. Login, Forgot Password, factor removal, and Recovery Code
   regeneration all need an active account or an authenticated session, and a
   disabled account can obtain neither. The disabled account therefore keeps
   its old factor until a reviewed recovery path exists (#2309, #666); do not
   invent a SQL deletion and do not claim that re-sealing repairs exposure.
   Recovery Codes remain independent of the keyring, but they only complete a
   login for an active account; they do not authorize removal on their own.
5. Decide recovery only after the holder is verified through a trusted
   independent channel and password and Recovery Code exposure is assessed.
   - If the password may be exposed, keep the account disabled and escalate.
     A disabled account cannot change or reset its password, and restoring it
     would let the old password and seed sign in again.
   - If the password is confirmed uncompromised and the seed alone is the
     exposure, `user:restore` is the only route in. The holder signs in with
     the old seed after branch A, or an unused Recovery Code after either
     branch, removes the factor with a fresh
     password through `DELETE /v1/auth/mfa`, enrolls and confirms a genuinely
     new seed, and saves the new Recovery Codes. The seed alone does not sign
     in without the password, which is why this is acceptable only while the
     password is trusted. Re-enrollment and Recovery Code regeneration are not
     substitutes for removal.
     After branch B, if the holder has no unused Recovery Code, TOTP
     sign-in answers `503 AUTH_MFA_UNAVAILABLE`, no session can be created to
     remove the factor, and the account stays disabled pending #2309.
     Removal revokes all Refresh Sessions and Web Sessions; stateless User Access
     JWTs already issued can remain valid for up to 15 minutes (ADR-0087).
     Confirm the new factor and session containment before closing the incident.

## Customer messages

Send from the support mailbox to the owner contact of each affected
Organization. The channel does not depend on the AIHUB host, so it still works
when the host is the problem. Only the incident lead sends them. AIHUB has no
status page; if one is added, it must be hosted off the AIHUB host.

Never include internal identifiers (container, host, commit, database, or
Vault names), stack traces, AI Service response content, or another customer's
name. A customer's own `request_id` values are fine.

**Investigating**

> Subject: [AIHUB] Investigating: <short symptom, e.g. "Speaking grading errors">
>
> Since <time, UTC+7>, some <operation> requests are failing with <status, e.g.
> HTTP 503>. We are investigating. <Whether failed requests count against
> quota, and whether retrying is safe for this operation: check before
> sending.> Next update by <time>.

**Identified**

> Subject: [AIHUB] Identified: <short symptom>
>
> We have found the cause of the <operation> failures that started at <time>
> and are applying a fix. <What the customer should do, or "No action is
> needed.">. Next update by <time>.

**Monitoring**

> Subject: [AIHUB] Monitoring: <short symptom>
>
> A fix was applied at <time>. <operation> requests are succeeding again and we
> are watching to confirm. If you still see failures, reply with the
> `request_id`. Next update by <time>.

**Resolved**

> Subject: [AIHUB] Resolved: <short symptom>
>
> Between <start> and <end> (UTC+7), <what failed, in customer terms>.
> <Was anything charged, lost, or exposed: say so plainly.> The service has been
> working normally since <time>. We will share a summary of the cause and what
> we are changing by <date>.

A suspected personal-data breach changes who decides the wording and the
deadline: record the decision in the incident record and follow #380.

## Incident record

One private document per incident, kept with the evidence copies, not in this
repository. It is the decision log the notification deadline (#380) is counted
from.

```text
Incident: <date> <short name>
Severity: <SEVn>, changes: <time> <from> -> <to> <reason>
Detected: <time UTC> by <alert / customer / person>
Lead: <name>

Timeline (UTC):
<time> <what happened or was decided, by whom>

Personal-data breach? <yes / no / unknown>
  Decided by: <name> at <time>
  Reasoning: <one paragraph>

Notifications:
<time> <recipient: Organization / authority / data subject> <channel> <by whom>

Closed: <time> Impact: <customers, operations, duration, data>
```

## Postmortems

Blameless: describe what the system and the process allowed, not who made a
mistake.

**Where:** `docs/operations/postmortems/<YYYY-MM-DD>-<short-name>.md`, one file
per incident, reviewed like any other change. The repository is public, so a
postmortem names a weakness that is still unfixed as a category with its
issue number, without hosts, addresses, account names, or versions. Details go
in the private incident record. A security incident's postmortem is published
only after its fixes ship.

**Rule:** every follow-up becomes a GitHub issue before the postmortem merges,
and the postmortem links it. A follow-up without an issue is not a follow-up.

Template:

```markdown
# Postmortem: <title>, <date>

Blameless. Times are UTC. Severity: <SEVn>. Incident lead: <role>.

## Summary

<three sentences: what broke, how it was found, how it was fixed>

## Impact

- **Customers:**
- **Releases:**
- **Data:**

## Timeline

| Time (UTC) | Event |
| ---------- | ----- |

## What went wrong

## What went well

## Follow-ups

- #<issue>: <what it changes>

## Gaps found in the incident process
```

Postmortems so far:

- [2026-10-17: shared Vault sealed after the host was powered off](postmortems/2026-10-17-vault-sealed-after-power-off.md)

## Drills

| Drill                                                                                                                                  | Cadence                                                                                                                                                                   | Owner                                     | Next due   |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------- |
| Postgres restore rehearsal, both databases (`.github/workflows/restore-rehearsal.yml`)                                                 | Weekly (Monday 03:37 UTC), rotating `hourly`, `daily`, `monthly`, `random-daily`; 8-day alert window; and after any change to the backup job (start the workflow by hand) | `restore-rehearsal` workflow / Operations | Automated  |
| Game day: fault scenarios (#328), a rollback (#289), a restore, a reboot drill (#396), compared with the previous run's recovery times | Quarterly                                                                                                                                                                 | Responder                                 | 2027-01-18 |
| Tabletop of this process against a past incident, including one security scenario                                                      | With each game day                                                                                                                                                        | Responder                                 | 2027-01-18 |

A regression in a measured recovery time becomes an issue. The restore
rehearsal runs unattended **off-host** on an ephemeral GitHub-hosted runner
using a dedicated rehearsal `age` key in the `restore-rehearsal` Environment;
the private key never reaches the Production host
([Postgres backups](deploy-vps.md#postgres-backups),
[ADR-0286](../adr/0286-backups-write-once-multi-recipient-off-host-rehearsal.md)).

## Tabletop record, 2026-10-19

Walked through on paper, against two scenarios.

**Outage: AI Speaking returns HTTP 500 for one hour (2026-10-04, 55
consecutive errors).** Declare SEV2 (one operation). Preserve evidence: this
step would have kept the logs that were lost with the replaced container.
Mitigate: provider-caused, so no rollback; contact the AI Speaking team.
Communicate: "investigating" to Organizations that called Speaking that hour,
found from the usage records. Verify: an authenticated Speaking call returns
`200`. Gaps: none new; the downstream diagnosis gap is #234 and #235.

**Security: a customer API key is posted publicly, and a database credential is
used from an unknown address.** Declare SEV1. Preserve evidence, then
`key:revoke` the key and read its usage since the leak. The database credential
has no AIHUB-only rotation (#298, #365) and its use from an unknown address
raises no alert (#369). Record the breach decision for #380. Gaps: no backup
responder or escalation path if the responder is unreachable (#830).
