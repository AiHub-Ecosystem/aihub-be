# ADR-0202: Add Writing practice sessions to Public API v2

- Status: Accepted (Production rollout pending). The open Production risk is accepted by the owner until 2027-01-15; see [Open Production risk](#open-production-risk). Sandbox pilot routing and shutdown amended by [ADR-0215](0215-sandbox-writing-practice-session-upstream-assignment.md). Retention, session parameter binding, conflict mapping and exercise identity amended by [ADR-0254](0254-persist-writing-practice-history-behind-an-embedded-iframe.md).
- Date: 2026-11-28
- Related: [ADR-0007](0007-postgres-idempotency-no-distributed-locks.md), [ADR-0129](0129-public-route-and-response-convention.md), [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md), [ADR-0146](0146-ai-writing-micro-exercises-public-contract.md)

## Context

The Writing provider's v3 create operation plans a series of micro-exercises for one selected error pattern and persists generated exercises by session and index. The v2 create operation described in ADR-0146 serves callers that submit exercises individually. The Writing team confirms that the existing grading request also supports v3-generated `short_writing` exercises.

The provider's follow-up includes four complete dev response bodies for `1 → 3 → 2 → 2`. The current parser accepts their `data` for `choose_from_list`, `gap_filling`, and `short_writing`. The two responses for exercise 2 have identical `data`, and the second reports zero model usage. The provider also confirms that concurrent requests for an unfinished exercise can still call the model twice and overwrite the stored result.

## Decision

- Add `POST /v2/ielts/writing/practice-sessions/{session_id}/micro-exercises` under the existing `writing.exercise` scope and End-User identity rules. It dispatches to Writing's `POST /v3/create-micro-exercise`. Keep the existing public creation and grading routes available with their current contracts.
- The caller creates and retains a UUID for each practice session. Derive a stable provider session identifier from the AIHUB environment, authenticated Organization, resolved End-User ID, and caller UUID. This keeps the same caller UUID in separate namespaces even though the provider uses a global session key. Writing owns the plan and generated exercise state.
- Require `exercise_index` (a positive integer), `topic`, `writing_task`, `criterion`, and `error_code` in the body. An optional single `reference` carries `prompt`, `question_type`, `comments`, and optional `image_url` under existing Writing validation. Map an absent reference to `references: []`. Exercise type selection is provider-owned for this operation.
- Use the existing micro-exercise `meta` and `exercise` schemas and expose `planned_types` alongside them inside public `data`. The list reflects the plan at the time the response was produced. The provider plans indices 1–3 together and extends the plan one position at a time. Keep provider usage, cost, metrics, and messages internal.
- Require `Idempotency-Key` and reuse the existing 24-hour replay window. Callers retry with the same key, path UUID, and body, and honor `Retry-After`. Include the path UUID in the idempotency fingerprint so the same key and body on another session cannot replay the wrong exercise. Replaying a completed AIHUB response preserves the original plan snapshot and costs no extra quota. A new successful Production dispatch counts once toward quota even when the provider serves a stored exercise with zero model usage.
- Translate provider session conflicts to `409 WRITING_SESSION_CONFLICT`. Keep `IDEMPOTENCY_CONFLICT` for the existing key semantics. Translate a provider ownership refusal to `404 NOT_FOUND`. Preserve the existing gateway error envelope and map provider `502` and `504` to `AI_SERVICE_ERROR` and `AI_SERVICE_TIMEOUT` respectively.

## Wispace Sandbox pilot

Wispace QA uses an Organization created for synthetic-data testing and a Sandbox API key. Only Organizations on the configured allowlist can use the Writing dev upstream for practice-session create and reopen in Sandbox. Other Organizations and other Writing operations use the standard upstream. The public request and response contracts and Sandbox metering apply to the pilot.

- Use the [Sandbox provisioning runbook](../operations/sandbox-provisioning.md#5-issue-a-key-per-person) to create the dedicated Organization with the `writing` entitlement and issue a key with `--scopes writing.exercise --envs sandbox --target production`. Keep the key in the Wispace QA backend and send only synthetic learner identifiers and content.
- Add the dev-only Writing credential as `practice_preview_token` in [the Vault provisioning bundle](../../ops/vault/README.md#policy-bootstrap). Keep it in each Writing bundle replacement during the pilot. Vault Agent renders it to a separate file, so older images can ignore the file and still read their existing runtime secret document. Once the assets are staged, recreate the shared runtime `vault-agent` to load the new template and confirm the rendered file is nonempty without printing it.
- When the Writing team authorizes its standard credential for dev, set `AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN=true` to use the existing Vault-backed credential. This mode requires the exact Writing dev HTTPS origin below. The separate credential file and Vault Agent recreation are only needed when provisioning a dedicated credential.
- Set `AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS` to the approved Organization IDs, separated by commas without spaces. This list replaces the legacy `AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID` when both are set. Set `AIHUB_SANDBOX_WRITING_PRACTICE_URL` to `https://dev-api-ielts-writing.aihubproduction.com`. Apply the settings with a Sandbox slot replacement. Only Sandbox slots receive these settings and the credential file path. A configured pilot with a missing or invalid credential fails at startup.
- For UI acceptance, use one session UUID and separate idempotency keys for `1 → 3 → 2 → 2`. Verify that the last two responses contain the same exercise and that the final response omits the `Idempotent-Replay` header.
- At shutdown, stop Wispace QA traffic and revoke the dedicated key before rolling back to an image that predates the pilot. Clear both pilot Organization settings and the URL, reset the token option to false, then deploy those settings to Sandbox. Verify that the active slot has the pilot disabled and the previously enabled slot has drained. Editing the host environment file alone leaves the running slot on its startup snapshot. Once Writing Production passes the rollout gates below, have Wispace start new Production sessions with new UUIDs and idempotency keys.

## Before Production rollout

- Keep the budget hierarchy at 35 seconds in Writing, 45 seconds in AIHUB, and 55 seconds at nginx. Verify the provider timeout through AIHUB in the rollout environment.
- Require Writing to coalesce concurrent requests for the same session and exercise index. Verify that a second request arriving after the first disconnects while generation is still running gets the same exercise on success and does not cause a second generation or overwrite the result. Verify the response to a waiting request when generation fails and confirm when retry is safe.
- Record the provider's session and exercise storage without TTL in the [personal data inventory](../privacy/personal-data-inventory.md). Coordinate initial deletion requests with the Writing team by Organization and End-User ID. The deletion procedure also covers stored AIHUB replays for the affected subject. The 24-hour replay window is a retrieval limit.

### Gate evidence

Recorded by the owner on 2026-12-15 in [#2119](https://github.com/AiHub-Ecosystem/aihub-be/issues/2119).

- **Coalescing:** a captured run on Writing Dev for one session and exercise index, covering concurrent first requests, a request after the first caller disconnects, and a failed generation followed by a retry; plus the dated deployed revision and the applied `20261201_micro_generation_lease` migration on both Dev and Production. A concurrency run in Production is not required.
- **Timeout budget:** a request through AIHUB against Writing Dev, with a test-only forced delay, whose provider timeout surfaces as `AI_SERVICE_TIMEOUT` within AIHUB's 45-second budget; plus Writing's effective Production timeout values. If Writing cannot force a delay, a captured provider `504` with its elapsed time replaces the through-AIHUB run. Dev replaces the "rollout environment" named in the first bullet above because forcing a timeout in Production is not practical.
- The grading timeout hierarchy is tracked by [#1489](https://github.com/AiHub-Ecosystem/aihub-be/issues/1489), and the remaining practice-history gates by [ADR-0254](0254-persist-writing-practice-history-behind-an-embedded-iframe.md#before-production).

### Open Production risk

The route stays available in Production while the coalescing and timeout gates lack evidence. Until 2026-12-15, Production traffic on it came only from internal test Organizations. The accepted risk is that, if the lease migration is missing in Production, two concurrent requests for one exercise could produce two answer keys, so a learner could be graded against a key they never saw.

The acceptance ends, and Production refuses the operation before dispatch and quota reservation, at whichever comes first:

- 2027-01-15 without evidence for both gates;
- the first external customer Organization using the route in Production.

The refusal's design is deferred until one of these triggers fires. The Integration Guide and CHANGELOG change only when the gates close or the refusal ships.
