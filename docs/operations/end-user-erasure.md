# Customer end-user erasure

This runbook covers erasure of one `(organization_id, end_user_id)` subject across AIHUB's stores in both runtime databases. It is the Operator workflow for #2259 under [ADR-0231](../adr/0231-durable-cross-store-erasure-recovery.md). It does not close an AIHUB User Account and does not ban the End-User ID permanently.

## Before starting

- Confirm the customer's support reference and the exact Organization and End-User ID. Both are required for every subject operation.
- The workflow fences the subject in `UserIdentityGuard` as soon as it starts. New requests for that subject receive `409 END_USER_ERASURE_IN_PROGRESS` with `retryable: false`.
- Run every command from the Production tier, with `--target production` on `erase`, `erase-resume` and `erase-abandon`. The workflow lives in the control-plane database and one operation covers both tiers, so there is no Sandbox-only erasure; `--target sandbox` is refused.

## Start

Review the mutation preview first:

```sh
bun run cli end-user:erase --organization <org_id> --end-user <end_user_id> --reason <support_reference> --actor <operator> --reviewed true --target production --dry-run true
```

After reviewing it, repeat the same command without `--dry-run true`. `--reviewed true` is required, and the Organization must exist and be active. Starting the same active subject again returns the existing operation rather than creating a second one.

Active Organization owners and admins can also start and read status through the Console-session routes `POST /v1/organizations/{organization_id}/end-user-erasures` and `GET /v1/organizations/{organization_id}/end-user-erasures/{operation_id}` (also served on `/v2`; refused on the Sandbox host, #2720). A new customer-started workflow writes an `organization.end_user_erasure_started` audit event containing only the `operation_id` (never the End-User ID or reference) alongside the Security journal entry. `resume` and `abandon` stay Operator-only.

## Status

```sh
bun run cli end-user:erasure-status --organization <org_id> --end-user <end_user_id>
```

The output has one coarse workflow line (`in_progress`, `action_required`, `completed`, or `abandoned`) and one row per step with its environment, status, attempts, safe error code, and update time. It never prints request bodies, tokens, object keys, or provider responses.

## Resume

```sh
bun run cli end-user:erase-resume --organization <org_id> --end-user <end_user_id> --reason <support_reference> --actor <operator> --target production
```

Resume re-arms `unresolved` and `action_required` steps. It cannot turn an unresolved provider boundary into a completed one.

## Abandon

```sh
bun run cli end-user:erase-abandon --organization <org_id> --end-user <end_user_id> --reason <support_reference> --actor <operator> --target production
```

Abandon stops automatic retries and releases the admission fence, but keeps the workflow and step evidence. Use it only when the remaining risk has been reviewed; it is not evidence that erasure completed.

## Scheduled sweep

The host crontab runs `end-user-erase-sweep` every five minutes on each tier. The sweep claims leased steps for its own environment, executes them, and records the outcome. The Sandbox sweep records its progress in the Production control plane through the `aihub_sandbox_reader` login, which can change Sandbox steps only. Leases use the Postgres clock, so a stale worker cannot overwrite a replacement claim.

## Writing provider credentials

The Writing provider erasure call is optional and separate from grading credentials:

- Production: `AIHUB_WRITING_PRIVACY_ERASURE_URL` and `AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE`
- Writing Dev: `AIHUB_WRITING_PRIVACY_ERASURE_DEV_URL` and `AIHUB_WRITING_PRIVACY_ERASURE_DEV_TOKEN_FILE`

The call is `DELETE /v1/privacy/user-data` with the End-User ID in `X-AIHUB-User-Id`. AIHUB sends it once with the original `org_...` Organization ID and once with the UUIDv5 derived by `providerOrganizationId` (ADR-0143 decision 13). The step completes only when both calls return `2xx`; a repeated sweep safely repeats both. A missing credential or `401` leaves the step `action_required`. A `503` carrying `Retry-After` is retried; a `503` without it is the non-retryable `erasure_disabled` answer and leaves the step `action_required`. The body is never read.

For a manual provider deletion, make a pass for each Organization value. Derive the UUID with the repository helper (from the repository root):

```sh
bun -e "import { providerOrganizationId } from './src/downstream/writing/v3/writing-v3-organization-id.ts'; console.log(providerOrganizationId(process.argv[1]))" org_acme
```

Any earlier manual deletion using only `org_...` needs a second pass with the derived UUID.

Vault Agent renders the optional `privacy_erasure_token` field of `secret/aihub/<environment>/ai-writing` to `/run/secrets/aihub/writing-privacy-erasure-token` (empty when absent). Compose passes `AIHUB_WRITING_PRIVACY_ERASURE_URL` to the two Production app slots only (`app` and `app-slot-b`), never to Sandbox, and sets `AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE` only when the URL is nonempty. To enable the step:

1. Run a release that includes this wiring (the step stays `not_configured` while the URL is empty).
2. Add `privacy_erasure_token` to `secret/aihub/production/ai-writing` with `vault kv patch`, never `put`, because `put` replaces the entire `ai-writing` record including the grading token.
3. Recreate only `vault-agent` and confirm `/run/secrets/aihub/writing-privacy-erasure-token` is nonempty without printing it.
4. After the owner's approval, set `AIHUB_WRITING_PRIVACY_ERASURE_URL` in `.env.production`; it takes effect with the next release of a new revision. Re-running the CD run of the active revision skips the cutover, and a manual `blue-green-host.sh deploy` cannot pull the image outside a CD run (the host has no registry login, #366).
5. Run `end-user:erase-resume` for workflows whose `writing_provider` step is already `action_required`.

To disable the step, clear `AIHUB_WRITING_PRIVACY_ERASURE_URL` in `.env.production`; it takes effect with the next release of a new revision, because re-running the CD run of the active revision skips the cutover and a manual `blue-green-host.sh deploy` cannot pull the image outside a CD run (the host has no registry login, #366). To stop deletions without waiting for a release, remove the `privacy_erasure_token` field from the Production `ai-writing` record (`secret/aihub/production/ai-writing`) with a KV v2 merge patch setting that field to `null`; never use `put`, because `put` replaces the entire `ai-writing` record including the grading token. Within about five minutes, Vault Agent re-reads the secret and renders `/run/secrets/aihub/writing-privacy-erasure-token` empty, and the step reads that file on every provider call and answers `not_configured`.

The endpoint is deployed on Production and was proven there on 2026-12-29 with a synthetic learner (#2707). The credential was delivered and the owner approved the enablement the same day (#2259). While the step is off, provider deletion is manual by both Organization values and End-User ID.

## Speaking, logs and backups

- The control-plane Speaking step calls `DELETE /v1/privacy/user-data` once on the configured Speaking provider. The current AIHUB Production and Sandbox deployments use the same Speaking endpoint; the call sends the dedicated bearer token and the Organization and End-User IDs in headers. The step completes on `2xx`; retryable `503`s honor `Retry-After`, while missing configuration and `401` require operator action. Speaking jobs and result ownership stay held until this step completes.
- The Speaking deletion endpoint removes the learner's matching API request-log rows synchronously. General API logs have a 90-day default retention. AIHUB's `logs` step waits 30 days from the fence start. Speaking's Docker logs rotate by size (five 50 MB files), which gives no deletion deadline.
- The `backups` step records the restore replay requirement and the 365-day monthly retention policy. [Encrypted Postgres backups](deploy-vps.md#postgres-backups) include `ielts_speaking_db` on the hourly, daily and monthly schedules. Expiration is asynchronous. A pre-erasure backup can retain rows past day 365. Keep the restored Speaking database isolated until operators verify the original HMAC key and reapply erasures since the Restore point. The AIHUB Security journal alone cannot restore Speaking's suppression markers.
- The Speaking endpoint can delete only the exact S3 keys it can recover from response rows. Check versioning and lifecycle separately. Legacy audio with no recorded key and object backups need separate verification ([AiSpeaking #5](https://github.com/AiHub-Ecosystem/AiSpeaking/issues/5), [#386](https://github.com/AiHub-Ecosystem/aihub-be/issues/386)).

Speaking provider configuration is Production-only in AIHUB's control-plane
runtime. Set `AIHUB_SPEAKING_PRIVACY_ERASURE_URL` and provision the dedicated
`privacy_erasure_token` field under the Production `ai-speaking` Vault record.
AIHUB reads it from `/run/secrets/aihub/speaking-privacy-erasure-token`; it is
not the Speaking grading credential. Keep the URL empty until the route is
deployed and its stable HMAC key has an approved off-host recovery path.

## Completion

The workflow is `completed` only when every step is completed. An `unresolved` or `action_required` step keeps the subject fenced and the workflow `action_required`; a `held` step (retention, another environment, or a live Speaking job) keeps the fence but leaves the workflow `in_progress` because the sweep re-evaluates it. Do not report erasure as complete to the customer while the fence remains.
