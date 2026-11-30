# ADR-0202: Add Writing practice sessions to Public API v2

- Status: Accepted (Production rollout pending)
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

## Before Production rollout

- Keep the budget hierarchy at 35 seconds in Writing, 45 seconds in AIHUB, and 55 seconds at nginx. Verify the provider timeout through AIHUB in the rollout environment.
- Require Writing to coalesce concurrent requests for the same session and exercise index. Verify that a second request arriving after the first disconnects while generation is still running gets the same exercise on success and does not cause a second generation or overwrite the result. Verify the response to a waiting request when generation fails and confirm when retry is safe.
- Record the provider's session and exercise storage without TTL in the [personal data inventory](../privacy/personal-data-inventory.md). Coordinate initial deletion requests with the Writing team by Organization and End-User ID. The deletion procedure also covers stored AIHUB replays for the affected subject. The 24-hour replay window is a retrieval limit.
