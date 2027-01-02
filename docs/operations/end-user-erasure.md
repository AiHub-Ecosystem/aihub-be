# Customer end-user erasure

This runbook covers erasure of one `(organization_id, end_user_id)` subject across AIHUB's stores in both runtime databases. It is the Operator workflow for #2259 under [ADR-0231](../adr/0231-durable-cross-store-erasure-recovery.md). It does not close an AIHUB User Account and does not ban the End-User ID permanently inside AIHUB (AI Speaking is an exception; see [Speaking provider credentials](#speaking-provider-credentials)).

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

## Speaking provider credentials

The AI Speaking erasure call is optional and uses a separate static bearer token from the grading credentials (`x-client-id` / `x-secret-key`):

- Production: `AIHUB_SPEAKING_PRIVACY_ERASURE_URL` and `AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE`

Contract details, deleted data, remaining data, and open items are in [ai-speaking-privacy-erasure-v1.md](../contracts/ai-services/ai-speaking-privacy-erasure-v1.md) (#2781). AIHUB has not called the route yet, and no captured Production run exists on either side, so the first live test should use one synthetic learner.

The call is `DELETE /v1/privacy/user-data` with the End-User ID in `X-AIHUB-User-Id`. AIHUB sends it once with the original `org_...` Organization ID and once with the UUIDv5 returned by `speakingSandboxOrganizationId` (ADR-0140 decision 2), stopping on the first answer that is not `completed`. The step completes only when both calls return `2xx`; a repeated sweep safely repeats both, and `204` does not prove that data existed. A missing credential or `401` leaves the step `action_required`. A `503` carrying `Retry-After`, a network error, or a 15 s timeout retries with `speaking_provider_unavailable`; a `503` without `Retry-After` means the provider has no token configured and leaves the step `action_required` (`provider_disabled`). `400`, `422`, and other statuses leave the step `action_required` (`unexpected_status`). The body is never read.

Important limits:

- **Permanent erasure.** After erasure, AI Speaking permanently blocks storing new results for that `(Organization ID, End-User ID)` pair. A later question grading call can return `200`, while reading that result back returns `404`. Customers must not reuse an erased End-User ID (ADR-0231 amendment, 2027-01-02).
- **Abandon does not undo erasure.** Abandoning a workflow after the call ran does not undo an erasure at AI Speaking.
- **Legacy v1 records.** Old v1 records from before 2026-10-31 are not erased automatically because they share one default Organization value across Organizations.
- **Rotation.** Only one erasure token is valid at a time with no overlap period, so a rotation must be agreed by both teams.

Vault Agent renders the optional `privacy_erasure_token` field of `secret/aihub/<environment>/ai-speaking` to `/run/secrets/aihub/speaking-privacy-erasure-token` (empty when absent). Compose passes `AIHUB_SPEAKING_PRIVACY_ERASURE_URL` to the two Production app slots only (`app` and `app-slot-b`), never to Sandbox, and sets `AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE` only when the URL is nonempty.

Do not enable this step until all three conditions hold:

1. The erasure token arrived through a private channel.
2. The AIHUB owner approved enabling the step.
3. The key-recovery condition in [vault-recovery.md](vault-recovery.md#current-state) (the paragraph naming `PRIVACY_ERASURE_HMAC_KEY`) is settled.

To enable the step once those conditions hold:

1. Run a release that includes this wiring (the step stays `not_configured` while the URL is empty).
2. Add `privacy_erasure_token` to `secret/aihub/production/ai-speaking` with `vault kv patch`, never `put`, because `put` replaces the entire `ai-speaking` record including the grading credentials.
3. Recreate only `vault-agent` and confirm `/run/secrets/aihub/speaking-privacy-erasure-token` is nonempty without printing it.
4. Set `AIHUB_SPEAKING_PRIVACY_ERASURE_URL` in `.env.production`; it takes effect with the next release of a new revision. Re-running the CD run of the active revision skips the cutover, and a manual `blue-green-host.sh deploy` cannot pull the image outside a CD run (the host has no registry login, #366).
5. Run `end-user:erase-resume` for workflows whose `speaking_provider` step is already `action_required`.

To disable the step, clear `AIHUB_SPEAKING_PRIVACY_ERASURE_URL` in `.env.production`; it takes effect with the next release of a new revision, for the same #366 reason as above. To stop deletions without waiting for a release, remove the `privacy_erasure_token` field from `secret/aihub/production/ai-speaking` with a KV v2 merge patch setting that field to `null`; never use `put`, because `put` replaces the entire `ai-speaking` record including the grading credentials. Within about five minutes, Vault Agent re-reads the secret and renders `/run/secrets/aihub/speaking-privacy-erasure-token` empty, and the step reads that file on every provider call and answers `not_configured`.

## Logs and backups

- The `logs` step completes only after the 30-day retention bound from the fence start. The fence holds until then.
- The `backups` step records that the workflow row is available for restore replay and that database dumps have a 365-day bound. Object-backup scope remains unresolved.

## Completion

The workflow is `completed` only when every step is completed. An `unresolved` or `action_required` step keeps the subject fenced and the workflow `action_required`; a `held` step (retention, another environment, or a live Speaking job) keeps the fence but leaves the workflow `in_progress` because the sweep re-evaluates it. Do not report erasure as complete to the customer while the fence remains.
