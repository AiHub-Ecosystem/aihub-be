# ADR-0254: Persist Writing practice history behind an AIHUB-hosted embedded iframe

- Status: Accepted for implementation by the AIHUB owner @lengocanh2005it on 2026-12-13 in [#2410](https://github.com/AiHub-Ecosystem/aihub-be/issues/2410). Production availability stays gated on the provider evidence under [Before Production](#before-production).
- Date: 2026-12-13
- Amended 2026-12-14 after [Writing's review](https://github.com/AiHub-Ecosystem/aihub-be/issues/2410#issuecomment-7685158252), before any implementation: a `gap_filling` answer is one string matched against accepted alternatives (decision 11); the replay comparison covers only `meta` and `exercise` (decision 8); the grading field mapping and the soft-fail rule are explicit (decisions 14 and 15); the provider gates record Writing's answers.
- Amends: [ADR-0202](0202-writing-practice-sessions.md) (retention, session parameter binding, conflict mapping, exercise identity); [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md) decision 2 (Writing now receives the identity headers); [ADR-0078](0078-application-security-headers-and-edge-hsts.md) (one framable route)
- Related: [ADR-0146](0146-ai-writing-micro-exercises-public-contract.md) (remains Proposed; this record does not depend on its acceptance), [ADR-0215](0215-sandbox-writing-practice-session-upstream-assignment.md), [ADR-0056](0056-customer-sandbox-test-tier.md), [ADR-0007](0007-postgres-idempotency-no-distributed-locks.md), [ADR-0129](0129-public-route-and-response-convention.md), [ADR-0130](0130-collection-routes-are-paginated-by-limit-and-cursor.md), [#2409](https://github.com/AiHub-Ecosystem/aihub-be/issues/2409), [#2411](https://github.com/AiHub-Ecosystem/aihub-be/issues/2411), [#2119](https://github.com/AiHub-Ecosystem/aihub-be/issues/2119), [#1489](https://github.com/AiHub-Ecosystem/aihub-be/issues/1489), [#1456](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456), [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259), [#2203](https://github.com/AiHub-Ecosystem/aihub-be/issues/2203), [#2151](https://github.com/AiHub-Ecosystem/aihub-be/issues/2151), [#2229](https://github.com/AiHub-Ecosystem/aihub-be/issues/2229)

## Context

ADR-0202 publishes Writing practice-session micro-exercises, but AIHUB keeps a generated exercise only for the 24-hour idempotency replay window. Grading under ADR-0146 is stateless: a practice score is not tied to any generated exercise, and the customer application must hide answer keys itself. Customers want learners to reopen an exercise, submit attempts, and see a history whose scores AIHUB, not the browser, established.

The owner approved the design decisions in the [#2410 issue body](https://github.com/AiHub-Ecosystem/aihub-be/issues/2410). Writing answered the provider questions in [its comment](https://github.com/AiHub-Ecosystem/aihub-be/issues/2410#issuecomment-7649684401), describing `api-ielts-writing` `master` `a0615c3` (2026-12-03). That is code behavior, not deployment evidence. The owner, who also owns the iframe and Customer Web integration, recorded the iframe and AIHUB decisions in [the decisions comment](https://github.com/AiHub-Ecosystem/aihub-be/issues/2410#issuecomment-7665522112). This record is the canonical, self-contained form of both.

Facts from Writing that shape the decision:

- Writing v3 creation coalesces concurrent requests for one session and index under a 35-second generation lease (migration `20261201_micro_generation_lease`). A completed exercise is never regenerated or overwritten, and generation continues after the caller disconnects. A dead worker's lease expires after 35 seconds; a `502`/`504` marks the item `failed` and the next request generates again.
- Writing locks only `writing_task` and `error_code` per session. `criterion` is stored but not compared, and `topic` and `references` are per exercise.
- Writing returns `409 conflict` for a session conflict, an out-of-range `exercise_index`, and a reclaimed generation lease. Only the last is retryable, and nothing but message text tells them apart.
- Writing stores sessions and exercises without TTL, keyed by `organization_id` and `X-AIHUB-User-Id`, including request `references` that carry learner essay excerpts. It has no deletion API.
- Writing grading is stateless and returns an integer `score` and `comment`. Regrading the same answer is a new model call and may score differently.
- If `X-AIHUB-Organization-Id` is missing, Writing substitutes an all-zero Organization.

## Decision

### Scope

1. The MVP covers practice-session micro-exercises, including the provider-selected `short_writing`. Retained history for standalone stateless micro creation (ADR-0146) and for long-writing creation is deferred; those routes keep their current contracts.

### Ownership and identity

2. Every exercise, attempt, and grade record is owned by the triple (Environment, Organization, End-User ID). Every read and write filters by all three; another owner receives `404 NOT_FOUND`. Existing Organization identity policy resolves the End-User ID, as for every graded request.
3. The caller creates and retains a session UUID. AIHUB keeps deriving the provider session identifier as ADR-0202 specifies. AIHUB assigns an `exercise_id` (an opaque UUID) unique per owner, caller session UUID, and `exercise_index`. Provider identifiers confer no access authority.
4. AIHUB sends `X-AIHUB-Organization-Id` and `X-AIHUB-User-Id` on every practice-session dispatch, and never sends `exercise_type` there. Both are tested invariants. This amends ADR-0140 decision 2, which predates Writing receiving identity headers.

### Session parameter binding

5. AIHUB binds `writing_task`, `criterion`, and `error_code` for a caller session in Postgres under a unique constraint on the owner and session UUID. Under concurrent first requests the first committed binding wins; a request whose values differ receives `409 WRITING_SESSION_CONFLICT` (`retryable: false`) before any dispatch. AIHUB does not depend on provider-side criterion locking.
6. `topic` and `reference` are not bound. Each exercise uses the values of the request that generates it; a request that resolves to an already stored exercise returns the stored snapshot and ignores new values.

### Create, snapshot, and reopen

7. `POST /v2/ielts/writing/practice-sessions/{session_id}/micro-exercises` keeps its ADR-0202 request contract. On success AIHUB validates the provider response, stores it as an immutable exercise snapshot, and returns it. `data` keeps `meta`, `exercise`, and `planned_types`; `data.meta.id` stays for compatibility and `data.meta.exercise_id` is added. The provider owns plan growth: `planned_types` reports the plan at response time, and a completed same-key replay preserves its original plan snapshot.
8. A retry with the same session, index, and key replays. A provider-completed exercise is recovered after a disconnect or a local persistence failure, because the retry dispatches again and Writing returns the stored exercise. A new key for the same session and index resolves to the same local exercise; local uniqueness on (owner, session UUID, `exercise_index`) prevents duplicate snapshots, and a provider response whose `data.meta` or `data.exercise` differs from the stored snapshot is an `AI_SERVICE_CONTRACT_VIOLATION`, never an overwrite. The comparison excludes `planned_types` and provider usage, which report the current plan and zero model usage on a stored exercise. ADR-0202's metering stands: a new successful provider dispatch counts once even when it serves a stored exercise.
9. A completed replay recorded before this release has no `exercise_id`. AIHUB replays it unchanged for the rest of its 24-hour window. Such an exercise cannot be reopened, graded as a stored exercise, or attempted; the customer backend obtains an `exercise_id` by repeating the create with a new key.
10. `GET /v2/ielts/writing/practice-exercises/{exercise_id}` returns the stored snapshot in the create response shape, with the `planned_types` recorded when the snapshot was stored. It spends no provider quota and never reports the current plan. To read the current plan, the caller creates with a new key, which dispatches and is metered.

### Answers, scoring, and attempts

11. Attempt answers are keyed by question number (`questions_no` in the snapshot). An answer for a question number not in the snapshot, a value of the wrong type, or a value outside its range is `400 INVALID_REQUEST` with a field path. A question with no answer is unanswered: it is valid, scores as incorrect, and stays in the denominator. The answer shapes and correctness rules are:

| Type                       | Answer                                                                                                                      | Correct when                                                                                                                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `multiple_choice_single`   | one of `"A"`–`"D"`                                                                                                          | it equals the key                                                                                                                                                                                                 |
| `multiple_choice_multiple` | 1–4 distinct letters from `"A"`–`"D"`                                                                                       | the set equals the key set; no partial credit                                                                                                                                                                     |
| `choose_from_list`         | a string equal to one of `options`                                                                                          | it equals the key exactly                                                                                                                                                                                         |
| `gap_filling`              | a string for the question's single blank                                                                                    | its normalized form equals the normalized form of any key entry; the key lists the accepted alternatives, and normalization is NFC, trimming, internal whitespace collapsed to one space, and Unicode lowercasing |
| `annotation`               | an array of `{ start, end }` spans over `text_for_annotation`                                                               | the multiset of selected texts, each trimmed, equals the multiset of key strings exactly                                                                                                                          |
| `reorder`                  | an array of letters naming `options` by position (`"A"` is `options[0]`, continuing past `"D"` when there are more options) | it is a permutation of all option letters and joined with `-` equals the key (e.g. `"B-A-D-E-C"`)                                                                                                                 |

Annotation offsets count UTF-16 code units of `text_for_annotation`, as JavaScript `String.length` does. A span needs `0 <= start < end <= length`, must not split a surrogate pair, and must not overlap another span; otherwise the request is `400 INVALID_REQUEST`. A `reorder` array that is not a permutation is also `400 INVALID_REQUEST`. A `short_writing` answer is a string of at most 1,500 characters, graded only by Writing; the limit is AIHUB's own, because Writing sets none.

12. AIHUB verifies objective types from the stored answer keys. An objective attempt's verified result is `correct_count` and `total` (the snapshot's question count). Scores the client reports are stored separately and never become verified evidence.
13. Attempts are immutable submissions, written by `POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` with a required `Idempotency-Key`. The same key and body replays the same attempt ID; the same key with another body is `409 IDEMPOTENCY_CONFLICT`. An intentional resubmission uses a new key. A client completion timestamp is stored as informational.

### Stored-exercise grading

14. `POST /v2/ielts/writing/practice-exercises/{exercise_id}/grades` accepts `question_no` and `user_answer` with a required `Idempotency-Key`. AIHUB checks ownership before dispatch, reads the grading request from the snapshot (`instruction` from `meta.instruction`; `question_text`, `question_image` and `hint` from the question; `sample_answer`, `ai_grading_rubric` and `note` from its `correct`), and applies the answer limit of the stored type. Client data cannot override the exercise. It is metered as micro grading today.
15. Each grade records the SHA-256 hash of the exact UTF-8 answer bytes, the outcome, and on success the integer practice score from 1 to 10 and the comment. Same-key grading replays the same record; a new key creates another grade. A provider soft fail, which is any score outside 1 to 10 or an empty `comment`, is `AI_SERVICE_CONTRACT_VIOLATION` and is recorded as a failed grade with its safe structured error.
16. At attempt submission, inside the attempt's transaction, AIHUB selects for each Writing question the newest successful grade with the same owner, exercise, `question_no`, and answer hash whose commit precedes the submission. Newest is decided by server commit time, ties broken by grade ID. The attempt stores the selected grade IDs and never changes them; a grade that commits after the attempt is not included, and an idempotent retry replays the stored selection.
17. A `short_writing` attempt is `verified` only when every question has a selected grade; its aggregate is the mean of the selected scores, rounded half-up to one decimal. Otherwise it is `unverified` and has no aggregate, and each missing question is reported as `missing_grade`, or `grade_failed` when its newest matching grade failed. An objective attempt is always `verified`. An unverified attempt stays in history unchanged after later successful grading; the learner submits a new attempt.

### Persistence, metering, and limits

18. Exercise, attempt, and grade persistence each commit with their completed idempotency record in the same Postgres transaction. A persistence 5xx is a failed customer operation and spends no billable quota; internal provider dispatch and cost evidence is kept.
19. The records live in the request Environment's runtime database beside its idempotency records: Production in the Production database, Sandbox in the Sandbox database (ADR-0056). The embed configuration (decisions 27 and 28) is control-plane data in the Production control plane, read by Sandbox through a Shared connection.
20. GET routes and attempt writes do not dispatch, spend no provider quota, and pass the Organization's existing per-minute request rate limit. Completed same-key replay spends no extra quota.
21. `GET /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` returns the current owner's attempts newest-first by server commit time, ties broken by attempt ID, with ADR-0130 cursor pagination (`limit` 1–200, default 20). Request bodies stay within the existing 256 KiB limit. Grading keeps the ADR-0146 budgets: Writing 15 seconds, AIHUB 20, nginx 30.

### Conflicts and retry

22. AIHUB codes and retryability distinguish a permanent session or input conflict from a retryable generation or lease failure, independent of provider message text. Until Writing returns distinct codes, every provider `409 conflict` maps to `WRITING_SESSION_CONFLICT` with `retryable: false`; the rare reclaimed-lease case is reported as permanent, which degrades the retry experience but never corrupts data.
23. Writing has agreed to return `session_conflict`, `exercise_index_out_of_range`, and a retryable `generation_in_progress` with `Retry-After`. When it does, AIHUB maps the last to `409 WRITING_GENERATION_IN_PROGRESS` with `retryable: true` and forwards `Retry-After`, published as an additive error code. Provider `502`/`504` keep their ADR-0202 mapping.

### Retention and erasure

24. History is retained until an authorized erasure request. Erasure discovers a subject's data by (Organization, End-User ID) across both runtime databases: exercises, attempts, grades, session bindings, ADR-0215 assignments, and stored replays. The session bindings list the provider session identifiers to delete at Writing.
25. Erasure runs in the resumable workflow of #2259: it fences new work for the subject first, then settles in-flight requests, then deletes local records and replays and requests provider deletion. Until Writing provides a deletion contract, provider deletion is manual by Organization and End-User ID, and Production availability is blocked.

### Embedded iframe

26. **Artifact.** The iframe source lives in `AiHub-Frontend` under the iframe owner. Its build is an immutable, semver-versioned bundle stored in SeaweedFS at `embed/writing-micro/<version>/`. `aihub-be` serves the entry document at `/embed/writing-micro/v1/` and streams the pinned bundle from the same origin, because the application owns CSP and same-origin delivery keeps every iframe path relative. Rollback repins the previous bundle version in runtime configuration without a rebuild. Every bundle version in rotation speaks protocol version 1.
27. **Bootstrap.** The embed URL is `/embed/writing-micro/v1/?e=<embed_id>&parent=<origin>`. `embed_id` is a public, non-secret identifier of one Organization and Environment embed configuration; the Environment comes from the hostname. The entry is served only when `parent` exactly matches an allowlisted origin of that configuration, with `frame-ancestors <parent>` naming that one origin. Any other case returns `404` with `frame-ancestors 'none'`. The supplied origin is never trusted alone: the allowlist authorizes it and the browser enforces it, because it refuses a frame whose real parent differs. The iframe uses the same value as its exact `event.origin` check and explicit `targetOrigin`.
28. **Origins.** An audited Operator CLI command adds, removes, and lists embed origins per Organization and Environment. An origin is an exact serialized `https://host[:port]`: lowercase, no path, query, or wildcard, at most 20 per configuration. `http://localhost:<port>` is accepted in Sandbox only. Production rejects an empty allowlist. Revocation applies at the next entry load; an open frame keeps rendering until reload, and the immediate stop is API key revocation, because all data flows through the customer backend. Console self-service is deferred.
29. **Frame policy.** This amends ADR-0078 for one route. The entry document is served with `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; frame-ancestors <parent>; base-uri 'none'; form-action 'none'`, without `X-Frame-Options`, and with `Cache-Control: no-store`. Bundle files are immutable. `connect-src 'none'` makes credential isolation browser-enforced: the iframe cannot call AIHUB.
30. **Reverse proxy.** A partner may serve the iframe under its own domain through a reverse proxy. The allowlist then holds the partner's parent-page origins, the proxy passes `frame-ancestors` through unchanged and adds no `X-Frame-Options`, and the parent page checks `event.origin` against the partner's iframe origin.
31. **Messages.** The `wispace-micro` envelope is `{ protocol: "wispace-micro", version: 1, type, message_id, correlation_id?, revision, payload }`. The iframe sends `ready`, `grade.request`, `attempt.submit.request`, and `resize`; the parent sends `init`, `grade.result`, `attempt.submit.result`, and `error` (with `code`, `retryable`, and `retry_after_ms`). A result carries its request's `message_id` as `correlation_id`. The parent increments `revision` on each `init`, and the iframe drops messages for an older revision. Both windows check the exact origin and `event.source`, validate the envelope, cap payloads at 256 KiB, and send to an explicit target origin, readiness included; invalid messages are dropped silently. Within version 1, an unknown `type` is ignored and types are only added. A breaking message or trust change moves to `version: 2`, with both versions supported during migration.
32. **Customer integration.** The customer host, which can be a partner application, embeds the iframe and relays messages; its backend holds `X-API-Key` and calls AIHUB. The browser never calls AIHUB. The customer backend creates the session UUID (UUIDv4) and stores it with the learner, and creates and persists the create key before calling AIHUB. The iframe creates a grade or attempt key per learner action; the backend persists it as a pending operation before calling AIHUB and retries with the same key after a reload. Reopen reads the stored `exercise_id` with GET plus the attempt history, then sends `init`. The iframe holds no durable state, because browsers partition or block third-party iframe storage. In this repository, Customer Web keeps its established meaning (the `AiHub-Frontend` site); it is one possible customer host.

## Rollout

- Release readers before writers: a release that can read the new records and serve the new routes ships before one that writes them, so a rollback never strands written data.
- Prove Sandbox acceptance with a synthetic Organization: create, reopen, grade, attempt, history, the reload recovery in decision 32, and a reverse-proxied embed.
- Implementation and deployment are separate authorizations.

## Before Production

| Gate                          | Evidence                                                                                                                                                              | Tracked by          | State               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------- |
| Provider coalescing deployed  | Production runs `master` `a0615c3`, which contains the lease code; dated lease-schema checks for Dev and Production and a captured concurrent-request run are pending | #2119               | Awaiting provider   |
| Timeout hierarchy             | Effective Writing timeouts against 35/45/55 (create) and 15/20/30 (grade)                                                                                             | #1489, #2119        | Awaiting provider   |
| Distinct provider `409` codes | Decision 23 codes returned and captured; Writing agreed on 2026-12-14                                                                                                 | #2410               | Awaiting deployment |
| Provider deletion contract    | Writing proposed a deletion API on 2026-12-14; AIHUB requirements posted on #2410                                                                                     | #1456, #2259        | Awaiting provider   |
| Response invariants           | Plan-index check, answer-key membership, grade-critical fields                                                                                                        | #2203, #2229, #2151 | AIHUB work, open    |
| Non-empty origin allowlist    | Production embed configuration with at least one origin                                                                                                               | decision 28         | Per customer        |

## Alternatives

- **Keep history in the customer application:** rejected. AIHUB could not establish verified scores, and every customer would reimplement answer-key hiding.
- **Rely on provider criterion locking:** rejected; Writing does not compare `criterion`, and AIHUB's conflict contract would depend on provider internals.
- **Classify provider `409` by message text:** rejected; it ties the public contract to provider wording.
- **Authorize the embed with a signed token in the URL:** rejected. A token in the query reaches logs and history, and one in the fragment never reaches the server that must set `frame-ancestors`; the browser-enforced CSP already proves the parent origin.
- **Let the iframe call AIHUB directly:** rejected; it would put a credential in the browser.

## Consequences

- AIHUB becomes the durable store of learner practice history, including answer keys and learner answers, and the personal data inventory must record it with indefinite retention until erasure.
- New tables, routes, the embed route's CSP exception, and the Operator CLI command arrive through the child tickets of #2409, starting with #2411.
- An open frame survives origin revocation until reload; API key revocation is the hard stop.
- Until decision 23 ships, a reclaimed generation lease surfaces as a permanent conflict.

## Confirmation

- Specs pin decisions 4, 5, 8, 11, 16, and 17, with shared grading vectors used by both the iframe and AIHUB.
- A route spec checks the embed entry's headers for an allowlisted, a non-allowlisted, and an unknown `embed_id` request.
- Tenant-isolation specs (`test:tenant-isolation`) prove the `404` for another owner on every new route.
