# AIHUB Public API Changelog

This changelog tracks the public API contract version, independently of the
backend package version. `/v2` is the newest supported major; `/v1` stays
supported until its sunset.
Version headings use the date the release shipped. Record each newly added
public error code and value for an open response enum by name, as a code span
such as `` `PRECONDITION_FAILED` ``, under `Added` in the dated entry that
introduced it. `pnpm check:api-compatibility` refuses a release that leaves one
out.

## [2.45.1] - Unreleased

### Changed

- Customers can now request the `writing.progress` scope for a Production or
  Sandbox API key, so `GET /v2/ielts/writing/progress-insights` is open to them.
  An existing key does not gain the scope: create a new key (#2739, ADR-0293).

## [2.45.0] - Unreleased

### Added

- `GET /v2/ielts/writing/progress-insights` summarizes an End-User's graded
  Writing history under the new `writing.progress` scope (optional `task_type`
  and `limit` query parameters, default `20`, max `50`). Every successful call
  is billed as one unit, including `NO_DATA`; responses carry
  `Cache-Control: no-store`, and `HEAD` answers `404`. The route is published,
  and customers cannot request the `writing.progress` scope yet (#2739,
  ADR-0293).

## [2.44.1] - Unreleased

### Changed

- **Breaking behavior change:** A Writing Task 1 image URL whose host is an IP
  address is refused with `400 INVALID_REQUEST`, on grading and on the exercise
  routes. Public addresses were accepted before. Use a host name, or upload the
  chart to AIHUB (#376, ADR-0102). The matching `/v1` change ships as 1.36.1.

## [1.37.0] - Unreleased

### Added

- `API_VERSION_RETIRED` is now an answer on `/v1`: a route retired before its
  major returns it with `410`, and `details` names the successor or the client
  impact (#2783, ADR-0292).

### Changed

- **Breaking behavior change:** `POST /v1/ielts/speaking/grading` and
  `POST /v1/ielts/speaking/grading-json` are retired since
  2027-01-02T03:28:00Z, earlier than the published `/v1` sunset, because the AI
  Speaking service removed the operations behind them. Every request answers
  `410`; before this release it answered `502 AI_SERVICE_ERROR`. Send uploads to
  `POST /v2/ielts/speaking/questions/grade`. The JSON route has no direct
  successor: upload the audio and use a `/v2` grading job. The rest of `/v1`
  keeps its sunset (#2783, ADR-0292).

## [1.36.1] - Unreleased

### Changed

- **Breaking behavior change:** `POST /v1/ielts/writing/task1/grade` refuses an
  `image_url` whose host is an IP address with `400 INVALID_REQUEST`. Public
  addresses were accepted before. Use a host name (#376, ADR-0102). The matching
  `/v2` change ships as 2.44.1.

## [2.44.0] - Unreleased

### Added

- `POST /v2/ielts/writing/micro-exercises/retained` creates one explicitly
  selected standalone micro-exercise type and stores its owner-scoped snapshot
  before returning `meta.exercise_id` (Customer Web PR #166; ADR-0254).

## [2.43.0] - Unreleased

### Added

- Add an owner-scoped `GET /v2/ielts/writing/micro-exercises/{exercise_id}`
  contract for retained standalone micro snapshots, including
  `meta.exercise_id` and no `planned_types`, before a later release starts
  writing those snapshots (Customer Web PR #166, ADR-0254).

## [2.42.0] - Unreleased

### Added

- `POST /v2/auth/mfa/recovery-codes/regenerate` answers `409`
  `AUTH_RECOVERY_CODES_ALREADY_REGENERATED` when a retry presents the TOTP step
  its own committed replacement consumed, and
  `POST /v2/auth/mfa/enrollment/confirm` answers `409`
  `AUTH_MFA_ALREADY_ENABLED` when its retry lands after the factor was enabled.
  Both name the path to a new Recovery Code set instead of the generic
  invalid-credentials refusal (#2407, ADR-0087).

## [2.41.0] - Unreleased

### Added

- Active Organization owners and admins can list, add, and remove Production
  and Sandbox Writing iframe origins through the Organization management API.
  Origins are exact and capped at 20 per environment; the 21st returns
  `409 ORGANIZATION_CREATION_LIMIT_REACHED`, and removal stops existing iframe
  sessions on that origin (#2625, ADR-0254 decision 28, ADR-0283).

## [2.40.2] - Unreleased

### Changed

- `POST /v2/ielts/writing/embed-sessions` is no longer marked as Sandbox-only.
  Request and response shapes are unchanged. The description also states that
  the `exercise_id` form ignores `Idempotency-Key` (#2598, ADR-0283).

## [2.40.1] - Unreleased

### Changed

- `POST /v2/ielts/writing/embed-sessions` now opens `short_writing` and
  `long_writing` exercises for both the `exercise_id` form and the
  new-exercise form; the temporary objective-only refusal added in 2.40.0 is
  removed (#2596, ADR-0283).
- Learners can grade `short_writing` and `long_writing` questions from the
  Writing iframe with `POST /embed/writing-micro/v1/session/grades` (up to five
  provider grades per question per exercise in any rolling 24 hours across all
  sessions; past the limit returns `429 RATE_LIMITED` with `Retry-After`).
  Session attempt summaries now return `score: { aggregate }` (1 to 10, one
  decimal) or `score: null` when unverified for writing exercises, while
  objective types keep `score: { correct_count, total }`.

## [2.40.0] - Unreleased

### Changed

- `POST /v2/ielts/writing/embed-sessions` now also accepts new-exercise inputs
  (`topic`, `writing_task`, `criterion`, `error_code`, and optional
  `reference`) to create, retain, and open an exercise in one call, alongside
  the existing `exercise_id` form (never both). `Idempotency-Key` is required
  for the new-exercise form and optional for `exercise_id`; replays return the
  same `exercise_id` with a fresh iframe URL and token without dispatching
  again or spending additional quota, including after token expiry.
  `reference.image_url` must use the AIHUB chart host (`https://s3.wispace.app`).
  Until #2596 enables writing exercises in the iframe, a generated
  `short_writing` or `long_writing` exercise is retained and metered
  (`billableRequests: 0`, outcome `client_error`) but refused with
  `400 INVALID_REQUEST` and `details.exercise_id` (#2595, ADR-0283).

## [2.39.0] - Unreleased

### Added

- Optional `legal_acceptance` with `terms_of_service_version` and `privacy_policy_version` on registration, and `terms_of_service_version` on Self-serve Organization creation. Current-user responses expose `requires_acceptance`; `POST /me/legal-acceptances` records current versions. Mismatched versions return `409` (`LEGAL_ACCEPTANCE_REQUIRED`) (#737, ADR-0285).

## [2.38.0] - Unreleased

### Added

- `POST /v2/ielts/writing/embed-sessions` opens an owned retained objective
  exercise in the Writing iframe. It is Sandbox-only for the initial rollout,
  disabled by default per tier, and returns a new URL when repeated (#2594,
  ADR-0283).
- Learners can submit objective practice attempts from the Writing iframe. The
  submission response returns the total score only (no submitted answers or
  per-question results), each exercise accepts at most 20 iframe submissions in
  any 24 hours (`429 RATE_LIMITED` with `Retry-After`), and submitted attempts
  appear in the existing practice attempt history (#2594, ADR-0283).

## [2.37.1] - Unreleased

### Changed

- The `cursor` query parameter of the Organization audit event list routes is
  now documented as bound to the Organization it was issued under as well as to
  its filters: replaying it under a different Organization, or with different
  filters, is rejected (#2406). The matching `/v1` change ships as 1.33.1.

## [1.33.1] - Unreleased

### Changed

- The `cursor` query parameter of the Organization audit event list routes is
  now documented as bound to the Organization it was issued under as well as to
  its filters: replaying it under a different Organization, or with different
  filters, is rejected (#2406). The matching `/v2` change ships as 2.37.1.

## [1.34.0] - Unreleased

### Added

- Optional `legal_acceptance` with `terms_of_service_version` and `privacy_policy_version` on registration, and `terms_of_service_version` on Self-serve Organization creation. Current-user responses expose `requires_acceptance`; `POST /me/legal-acceptances` records current versions. Mismatched versions return `409` (`LEGAL_ACCEPTANCE_REQUIRED`) (#737, ADR-0285).

## [1.35.0] - Unreleased

### Added

- The `/v1` Organization Writing iframe origin routes match contract 2.41.0
  (#2625, ADR-0254 decision 28, ADR-0283).

## [1.36.0] - Unreleased

### Added

- The `/v1` MFA lost-response convergence matches contract 2.41.0: a
  confirmation retry answers `409` `AUTH_MFA_ALREADY_ENABLED` and a regeneration
  retry answers `409` `AUTH_RECOVERY_CODES_ALREADY_REGENERATED` (#2407,
  ADR-0087).

## [2.37.0] - Unreleased

### Changed

- **Breaking behavior change:** The five `/v2/ielts/...` Practice Content list
  routes (`writing/task1/templates`, `writing/task2/templates`,
  `speaking/library`, `listening/tests`, `reading/tests`) now return one
  uniformly random item per call (or an empty array if the upstream bank is
  empty) with `next_cursor: null` (#2608, ADR-0284). Calls are independent, so repeats
  are possible and the full bank cannot be traversed. `limit` and `cursor` are
  still accepted and validated (malformed `limit`, empty `cursor`, or undeclared
  parameters still return `400 INVALID_REQUEST`), and their values are ignored;
  `limit=500` and any non-empty `cursor` are now accepted. Response schemas and
  the two detail routes do not change. The OpenAPI `limit` parameter removes
  `maximum: 200` and `default: 20` to match the accepted input range.

## [2.36.0] - Unreleased

### Changed

- Speaking v2 Part and Test grading accept at most 512 identifiers in
  `response_ids` and 512 in `part_result_ids`. A longer list returns
  `400 INVALID_REQUEST`. A full Speaking Test needs far fewer (#2420, ADR-0255).

## [2.35.0] - Unreleased

### Added

- Organization audit events can name `organization.terms_changed`, for an
  operator's change to an Organization's commercial terms (#146). `detail.terms`
  lists the changed terms; it carries no values. This release only reads the
  value; a later one starts recording it. The matching `/v1` change ships as
  1.33.0.

## [1.33.0] - Unreleased

### Added

- Organization audit events can name `organization.terms_changed`, for an
  operator's change to an Organization's commercial terms (#146). `detail.terms`
  lists the changed terms; it carries no values. This release only reads the
  value; a later one starts recording it. The matching `/v2` change ships as
  2.35.0.

## [2.34.1] - Unreleased

### Changed

- `POST /v2/ielts/writing/long-writing-exercises` retains the exercise and
  returns `data.meta.exercise_id`, which the retained exercise read, grade,
  attempt and attempt-history routes accept (#2503, ADR-0254).
- Long Writing creation can return `409 WRITING_GENERATION_IN_PROGRESS` with
  `retryable: true` and a `Retry-After` header.

## [2.34.0] - Unreleased

### Added

- The `/v2/ielts/writing/practice-exercises/{exercise_id}` read, grade, attempt
  and attempt-history routes support standalone Long Writing exercises, which
  have no session ID or exercise index. `long_writing` is a new
  `data.meta.type` value on the read, and that response has no `planned_types`.
  Long Writing creation declares an optional `data.meta.exercise_id` but does
  not return it yet; a later release starts retaining new exercises (#2503,
  ADR-0254).

### Changed

- The retained grade and attempt routes accept Long Writing answers of up to
  4,000 characters. Short Writing stays at 1,500 characters and objective text
  answers stay at 2,000.

## [2.33.0] - Unreleased

### Changed

- The standalone Writing micro-exercise endpoint ignores the v3-only
  `exercise_index` and `reference` fields in `/v2` requests.

## [2.32.1] - Unreleased

### Changed

- `https://api.aihubproduction.com` is now the one base URL for Sandbox and
  Production, and the API key selects the environment: a key that starts with
  `aihub_sandbox_` runs in Sandbox, and every other key runs in Production.
  `https://sandbox.aihubproduction.com` still serves Sandbox, so existing Sandbox
  integrations keep working without a change (#2508, ADR-0277).

## [1.32.1] - Unreleased

### Changed

- `https://api.aihubproduction.com` is now the one base URL for Sandbox and
  Production, and the API key selects the environment: a key that starts with
  `aihub_sandbox_` runs in Sandbox, and every other key runs in Production.
  `https://sandbox.aihubproduction.com` still serves Sandbox, so existing Sandbox
  integrations keep working without a change (#2508, ADR-0277).

## [2.32.0] - Unreleased

### Added

- A Writing practice-session generation lease conflict returns
  `409 WRITING_GENERATION_IN_PROGRESS` with `retryable: true`; AIHUB forwards
  a valid provider `Retry-After` value.

- `WRITING_GENERATION_IN_PROGRESS`

## [2.31.0] - 2026-12-19

### Added

- A Production graded request from an Organization whose monthly request quota
  is `0` now answers `403 PRODUCTION_ACCESS_REQUIRED` (non-retryable) instead
  of `429 QUOTA_EXCEEDED`: a zero quota means the Organization has no
  Production access until AIHUB enables it, so waiting does not help. A new
  Self-serve Organization starts this way, and Sandbox grading is unchanged
  (#370, ADR-0271).

- `PRODUCTION_ACCESS_REQUIRED`

## [2.30.0] - 2026-12-18

### Added

- `GET /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` returns
  the immutable attempt history of one retained practice exercise for the
  same Organization, Environment and End-User ID that owns it; any other
  owner receives `404`. Attempts are newest-first by the server receipt time
  stamped at submission, ties broken by attempt ID, with cursor pagination
  (`limit` 1-200, default 20). `completed_at` is stored informational client
  data and never orders the page. Each attempt keeps the reported score, the
  verified score, the selected grade evidence and any grading failure state,
  so later grading never changes an earlier attempt. A cursor is bound to its
  owner and exercise and cannot be replayed against another. Reading spends
  no provider quota (#2415, ADR-0254 decision 21).

This release ships in one step (no reader-first split): the route and its
response schema are new, and no older reader exists that could misread them.
Rollback: a 2.28.0 image has no route that serves attempt history, ignores
the new catalogue entry, and reads and writes the same attempt rows as
before. The erasure workflow change adds bounded attempt and grade delete
steps ahead of the existing exercise delete; a 2.28.0 sweep still finishes
the erasure through the exercise cascade, so no erased data becomes reachable
again.

- A request for an End-User whose erasure workflow is in progress now answers
  `409 END_USER_ERASURE_IN_PROGRESS`, keeping new work out while the subject is
  being erased (ADR-0231, #2259). The matching `/v1` change ships as 1.31.0.

- `END_USER_ERASURE_IN_PROGRESS`

## [1.32.0] - 2026-12-19

### Added

- A Production graded request from an Organization whose monthly request quota
  is `0` now answers `403 PRODUCTION_ACCESS_REQUIRED` (non-retryable) instead
  of `429 QUOTA_EXCEEDED`; a new Self-serve Organization starts with no
  Production access, and Sandbox grading is unchanged (#370, ADR-0271).

- `PRODUCTION_ACCESS_REQUIRED`

## [1.31.0] - 2026-12-17

### Added

- A request for an End-User whose erasure workflow is in progress now answers
  `409 END_USER_ERASURE_IN_PROGRESS` on the graded `/v1` routes, keeping new
  work out while the subject is being erased (ADR-0231, #2259).

- `END_USER_ERASURE_IN_PROGRESS`

## [2.28.0] - 2026-12-17

### Added

- `POST /v2/ielts/writing/practice-exercises/{exercise_id}/grades` grades one
  question of a retained practice exercise and returns an immutable AIHUB
  grade record (`grade_id`, `score` 1–10, `feedback`, `created_at`,
  `answer_sha256`, `outcome`). The exercise belongs to the calling
  Organization, Environment and End-User; a foreign or missing one is
  `404`. The retained instruction, question, hints, sample answer, rubric
  and note are the only grading inputs, an `Idempotency-Key` is required,
  and a same-key retry replays the original grade (#2414, ADR-0254
  decisions 11 and 14–18).
- Practice attempt responses add verification evidence (ADR-0254
  decision 17, #2414): `status` can now be `unverified` with
  `verified_score: null`, `grade_verification` names the selected grade per
  question with a reason for each unselected one, and `aggregate_tenths`
  carries the half-up mean of the selected scores in tenths. Only
  `short_writing` attempts can be unverified: before 2.27.0 the attempt route
  accepted only `gap_filling`, so no client received one. Edited answers,
  unanswered questions and unavailable grades never produce an aggregate,
  while `reported_score` stays separate.

This release ships in one step (no reader-first split): the grade route, the
`writing_practice_grades` table, the attempt columns and the replay fields are
all new, so no older reader exists that could misread them. Rollback: a 2.26.0
image has no route that reads attempt rows, but it does replay stored
idempotency bodies, and its attempt replay decoder checks only `attempt_id`
before passing the body through verbatim. A same-key replay of a 2.27.0
attempt within the 24-hour idempotency window therefore returns the stored
2.27.0 body unchanged, including `status: unverified`, `verified_score: null`,
`aggregate_tenths`, `grade_verification` and `end_user_id`; the older image
neither validates nor strips them. Most of that body was returned to the
client before, but `end_user_id` is stored only for subject erasure and the
first 2.27.0 response never carried it, so an older image can expose it on
replay. It ignores the new table and never writes an attempt row. The widened
`status`/`verified_score` constraints accept every value 2.26.0 writes.

A same-key replay returns the stored `data` unchanged. For a graded-envelope
response its `meta` is rebuilt per request (`request_id`, `total_ms` and
`gateway_overhead_ms` differ), the subject stamp is stripped, and
`meta.timing.downstream_ms` is reported as `0` as the integration guide
promises, because no AI Service call happens in the replaying request. The
attempt route's envelope carries only `meta.request_id`, itself rebuilt per
request, so the subject stamp is the only other difference there.

## [2.27.0] - 2026-12-16

### Changed

- `POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` now
  accepts attempts for all six objective exercise types: multiple choice
  (single and multiple), choose from list, gap filling, annotation and
  reorder (#2413). The server verifies each attempt from the retained
  exercise snapshot and answer key, keyed by `questions_no`. Only the new
  objective types can carry array answers: `answers` values are an array of
  option letters for multiple choice and reorder, and an array of
  `{ start, end }` annotation spans for annotation. `gap_filling` answer
  values and scoring are unchanged from 2.26.0, with the same normalization
  and alternatives rule. Non-canonical question keys such as `"01"`, which
  2.26.0 silently dropped, are now `400 INVALID_REQUEST` for every type
  (ADR-0254 decision 11). Unanswered questions stay in the denominator, and a
  malformed answer is `400 INVALID_REQUEST` with a field path. The response
  `answers` value widened from a string to the same union; the change is
  accepted under ADR-0254 because before this release the attempt route
  refused every non-gap-filling type with `400`, so no client ever
  received an array-valued answer.
- Practice-session creation now refuses an objective answer key AIHUB
  cannot grade: annotation phrases must occur exactly once as whole words
  (#2410) and may not be missing, overlapping, padded or repeated; reorder
  and multiple-choice keys must be valid; choose-from-list needs at least
  two options; question numbers must be unique; and a `gap_filling` key
  needs non-blank alternatives (2.26.0 accepted none or a blank one). An
  attempt against a stored key with a blank alternative now fails with a
  server error instead of grading an empty answer as correct.

## [2.26.0] - 2026-12-16

### Changed

- `POST /v2/ielts/writing/micro-exercises/grade` now publishes
  `data.comment` as a non-empty string (ADR-0146, ADR-0254 decision 15,
  #2418). A provider `200` whose comment is empty is a soft fail like a
  score outside 1–10: AIHUB answers `502 AI_SERVICE_CONTRACT_VIOLATION`,
  spends no customer quota, and records the failed request without provider
  usage. A well-formed grade always carries a comment, so no client that
  handled a success is affected.
- Model-generated text fields document that invisible characters are
  removed in addition to control characters: grading responses strip
  zero-width, tag, format and filler characters, keeping ZWJ only where
  it joins two emoji (#2058).

## [1.30.1] - 2026-12-16

### Changed

- Model-generated text fields document that invisible characters are
  removed in addition to control characters: grading responses strip
  zero-width, tag, format and filler characters, keeping ZWJ only where
  it joins two emoji (#2058). The matching `/v2` change ships in 2.26.0.

## [2.25.0] - 2026-12-15

### Added

- Organization API key creation and rotation accept an optional
  `Idempotency-Key` (ADR-0038 as amended, #303). Repeating a completed
  request with the same key and body replays the minted key metadata with
  `api_key: null` and `Idempotent-Replay: true` instead of minting a second
  key or failing on the revoked source key; the raw credential is disclosed
  on the first response only and never stored. Reusing the key with a
  different body is a `409 IDEMPOTENCY_CONFLICT`. The matching `/v1` change
  ships as 1.30.0.

## [1.30.0] - 2026-12-15

### Added

- Organization API key creation and rotation accept an optional
  `Idempotency-Key` (ADR-0038 as amended, #303). Repeating a completed
  request with the same key and body replays the minted key metadata with
  `api_key: null` and `Idempotent-Replay: true` instead of minting a second
  key or failing on the revoked source key; the raw credential is disclosed
  on the first response only and never stored. Reusing the key with a
  different body is a `409 IDEMPOTENCY_CONFLICT`. The matching `/v2` change
  ships as 2.25.0.

## [2.24.0] - 2026-12-15

### Changed

- Practice attempt submissions now carry `answers` as an object keyed by
  `question_no` (`{ "1": "increases" }`), matching ADR-0254 decision 11, the
  shared practice grading vectors, and the wispace-micro iframe bundle. The
  array form and the `answers_format` field shipped in 2.23.0 are removed;
  no client integrated against them. Accepted under ADR-0254 (#2412
  alignment).

## [2.23.0] - 2026-12-15

### Added

- `POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` stores
  one immutable gap-filling attempt against a retained exercise (ADR-0254,
  #2412). The server computes the verified score from the retained answer
  key and returns it beside the separately stored reported score; repeating
  the same `Idempotency-Key` and body replays the original attempt, while
  reusing the key with a changed body is a `409 IDEMPOTENCY_CONFLICT`.
  Submission spends no provider quota. Attempts for the other objective
  types and stored-exercise grading follow in later releases.
- Organization audit events can now name `organization.writing_embed_origin_added`
  and `organization.writing_embed_origin_removed` for embed origin changes.
  The matching `/v1` change ships as 1.29.0.

## [1.29.0] - 2026-12-15

### Added

- Organization audit events can now name `organization.writing_embed_origin_added`
  and `organization.writing_embed_origin_removed` when an operator registers
  or revokes a Writing embed origin (ADR-0254, #2412). The matching `/v2`
  change ships as 2.23.0.

## [2.22.0] - 2026-12-15

### Added

- Writing practice-session creation now returns `data.meta.exercise_id`, the
  AIHUB identifier of the retained exercise snapshot (ADR-0254, #2411).
  Creating the same session and `exercise_index` again — with a new key, or
  after the 24-hour replay window expires — returns the same `exercise_id`
  and exercise content. The field is additive for clients that ignore it;
  completed replays recorded before this release carry no `exercise_id` and
  replay unchanged for the rest of their window.
- `GET /v2/ielts/writing/practice-exercises/{exercise_id}` reads the retained
  snapshot in the create response shape for the same Organization,
  Environment, and End-User ID that created it; any other owner receives
  `404 NOT_FOUND`. The read spends no quota.

## [2.21.0] - 2026-12-13

### Added

- Every Bearer-authenticated route now bounds User Access JWT verification
  before the signature is checked (ADR-0253). Attempts whose token is refused
  are counted per caller address (an IPv6 caller by its /64); after 120 in 60
  seconds that address receives `429 RATE_LIMITED` with `Retry-After`
  before its token is read, until the window ends. A token that verifies is
  not counted, so valid traffic from a shared address is unaffected. When a
  process already has its verification capacity in flight, a request answers
  retryable `503 SERVICE_OVERLOADED` with `Retry-After`. Both codes already
  existed; clients that honour `error.retryable` need no change.
- The organization, membership and invitation routes that omitted it now
  document `503`, which the Bearer boundary could already return. The
  matching `/v1` change ships as 1.28.0.

## [1.28.0] - 2026-12-13

### Added

- Every Bearer-authenticated route now bounds User Access JWT verification
  before the signature is checked (ADR-0253). Attempts whose token is refused
  are counted per caller address (an IPv6 caller by its /64); after 120 in 60
  seconds that address receives `429 RATE_LIMITED` with `Retry-After`
  before its token is read, until the window ends. A token that verifies is
  not counted, so valid traffic from a shared address is unaffected. When a
  process already has its verification capacity in flight, a request answers
  retryable `503 SERVICE_OVERLOADED` with `Retry-After`. Both codes already
  existed; clients that honour `error.retryable` need no change.
- The organization, membership and invitation routes that omitted it now
  document `503`, which the Bearer boundary could already return. The
  matching `/v2` change ships as 2.21.0.

## [2.20.0] - 2026-12-10

### Changed

- `GET /v2/organizations/{organization_id}/api-keys` is now paginated by
  `limit` and `cursor` and returns `data.next_cursor` (ADR-0251, accepted
  under the ADR-0134 compatibility rule). The array beside `next_cursor` is
  one page, not the whole inventory: follow `next_cursor` until it is
  `null`. An Organization at or below the default page sees the same keys
  with `next_cursor: null`. Internal keys no longer appear in the inventory
  and no longer count toward the 50-key Bearer creation limit; operator
  issuance still bypasses that limit. The matching `/v1` change ships as
  1.27.0.

## [2.19.0] - 2026-12-09

### Added

- Compatible `/v2` successors for authentication, MFA, account and `/me`,
  Organization and API-key management, Sandbox, Speaking question lists,
  Speaking audio uploads, and Writing chart uploads. Methods, credentials,
  operation IDs, and request and response contracts are shared across majors.
- Uploads created through either major can be refreshed and completed through
  the other with the same asset, ownership, Environment, and retention checks.
- A generated route compatibility matrix and retirement evidence gate require
  supported-flow migration and Customer Web proof before a major can retire.
- The compatible v2 control-plane routes publish `PRECONDITION_FAILED`,
  `AUTH_MFA_UNAVAILABLE`, and `AUTH_RECOVERY_CODES_STALE` in their error contracts.
- Organization audit events in v2 publish the actions `organization.created`,
  `organization.renamed`, `organization.suspended`, `organization.restored`,
  `organization.identity_config_set`, `organization.identity_issuer_released`,
  `organization.entitlement_granted`, `invitation.sent`, `invitation.resent`,
  `invitation.accepted`, `invitation.revoked`, `membership.role_changed`,
  `membership.disabled`, `membership.owner_transferred`,
  `membership.owner_attached`, `api_key.created`, `api_key.rotated`, and
  `api_key.revoked`, with actor sources `authenticated_user`,
  `self_declared_operator`, and `legacy_unknown`.

### Migration

Use `/v2/speaking/audio/uploads` for v2 Speaking jobs and
`/v2/ielts/writing/task1/chart-uploads` for v2 Writing Task 1 flows. Compatible
control-plane routes migrate by changing `/v1/` to `/v2/`. `/v1` remains
supported during migration, with its published sunset on 2027-11-02.

## [1.26.1] - 2026-12-09

### Changed

- Publish `x-api-major-lifecycle` in the v1 OpenAPI document. Runtime successor
  links now name the concrete replacement operation. `grading-json` has no
  direct successor and retires with v1 under ADR-0138.
- Retired known routes report their specific successor or a null successor
  and client impact. Unknown paths and methods link major documentation.

## [2.18.1] - 2026-12-04

### Changed

- Document Speaking grading-job admission bounds: initially 6 queued or running
  jobs per Organization and 12 per Environment. Saturation returns retryable
  `429 RATE_LIMITED` with a 30–120-second `Retry-After`; unavailable backlog
  verification returns retryable `503 DATABASE_UNAVAILABLE`. A `202` confirms
  durable acceptance without guaranteeing success or a completion deadline.

## [1.27.0] - 2026-12-09

### Changed

- `GET /v1/organizations/{organization_id}/api-keys` is now paginated by
  `limit` and `cursor` and returns `data.next_cursor` (ADR-0251, accepted
  under the ADR-0134 compatibility rule). The array beside `next_cursor` is
  one page, not the whole inventory: follow `next_cursor` until it is
  `null`. An Organization at or below the default page sees the same keys
  with `next_cursor: null`. Internal keys no longer appear in the inventory
  and no longer count toward the 50-key Bearer creation limit; operator
  issuance still bypasses that limit.

## [1.26.1] - 2026-12-10

### Changed

- Organization identity configuration `PUT` recovery guidance now distinguishes
  repeating an unconditional write from retrying a conditional one. After a
  changed conditional save whose cache purge failed, re-read the configuration
  and retry with its current `ETag`; the identical request answers `412`.

## [1.26.0] - 2026-12-05

### Added

- `AUTH_MFA_UNAVAILABLE` (retryable HTTP `503`) distinguishes an unreadable
  TOTP seed from an incorrect code during login, Web Session creation,
  enrollment confirmation, removal by TOTP, Recovery Code regeneration,
  and account closure. These operational failures do not consume credential
  failure limits. Recovery Code sign-in and password-based removal remain usable.

## [2.18.0] - 2026-12-03

### Added

- `GET /v2/ielts/listening/tests/{id}` and
  `GET /v2/ielts/reading/tests/{id}` open full tests from their list ids, with
  Listening audio and Reading passages embedded where stored. They use the
  Practice Content Organization API key and share the lists' rate-limit budget.
  Question instructions, gap content, and passage HTML require consumer sanitization.

## [2.17.0] - 2026-12-03

### Changed

- The five `/v2/ielts/...` Practice Content list routes now require an
  Organization API key. Existing `writing.grade`, `speaking.grade`, and
  `writing.exercise` scopes are accepted, and the routes share a budget of 120
  requests per minute per Organization.
- Practice Content list responses no longer publish Wispace-specific
  identifiers: Writing `type_id`, `source_id`, `book_id`, and `test_id`;
  Speaking `original_id`; Listening `card_id`, `test_id`, `test_ref`, and
  `section_number`; and Reading `card_id`, `test_id`, and `passage_id`.

## [2.16.0] - 2026-12-01

### Added

- A Sandbox Writing practice session keeps its assigned Writing upstream.
  `WRITING_SESSION_RESTART_REQUIRED` (HTTP `409`) asks the caller to start a new session
  when the session's Writing Dev upstream is paused.

## [1.25.0] - 2026-12-02

### Added

- `POST /v1/auth/close-account` lets Customer Web close the signed-in
  User Account after re-authentication. `204` confirms erasure and `202`
  confirms closure with erasure incomplete. `AUTH_ACCOUNT_CLOSURE_SOLE_OWNER`
  (HTTP `409`) lists the Organizations that require an ownership transfer.

## [2.15.0] - 2026-11-30

### Added

- Create or reopen a micro-exercise in a Writing practice session with
  `POST /v2/ielts/writing/practice-sessions/{session_id}/micro-exercises`.
  The response includes `planned_types`. A request that conflicts with the
  session's task, selected error, or planned indices returns
  `WRITING_SESSION_CONFLICT` with HTTP `409`.
  Rollout evidence recorded on 2026-12-17 confirms provider coalescing and
  the 35/45/55-second creation timeout hierarchy (ADR-0202, #2119).
  The existing Production route remains available.

## [2.14.1] - 2026-11-29

### Added

- Bearer-authenticated requests are limited to 120 per minute per User Account;
  Identity Configuration saves have a separate limit of 10 per 15 minutes.
  Excess requests return `429 RATE_LIMITED` with `Retry-After`.

## [1.24.0] - 2026-11-30

### Added

- `GET /v1/auth/mfa` reports MFA status and the number of unused Recovery
  Codes for the signed-in account.
- `POST /v1/auth/mfa/recovery-codes/regenerate` replaces the set after password
  and TOTP verification. `AUTH_RECOVERY_CODES_STALE` signals that the client
  must read the current status before starting a new replacement.

## [1.23.0] - 2026-11-29

### Added

- Every User Access JWT-authenticated route declares `429 RATE_LIMITED` for the
  Bearer Request Rate Limit; identity configuration saves also have a separate
  10-attempt budget per 15 minutes. Both responses carry `Retry-After`.

## [2.14.0] - 2026-11-29

### Added

- Production Organizations without active identity verification can omit
  `X-User-Identity` when starting Writing grading, Writing exercises, or
  synchronous Speaking question grading. AIHUB returns its assigned ID in the
  `X-User-Identity` response header. Reuse the same ID for later steps.

## [1.22.0] - 2026-11-29

### Added

- `POST /v1/sandbox/demo/api-keys/trial` lets the authorized Customer Web BFF
  issue a 60-minute Sandbox key and a bound user ID when the trial is enabled.
  The key is scoped to `POST /v2/ielts/writing/task2/grade` in Sandbox.

## [1.21.0] - 2026-11-29

### Added

- Production Organizations without active identity verification can omit
  `X-User-Identity` when starting Writing grading, creating a Writing chart or
  Speaking audio upload intent, or grading Speaking synchronously. Speaking
  JSON-by-URL grading allows omission only for catalogue samples. AIHUB
  returns its assigned ID in the `X-User-Identity` response header. Reuse the
  same ID for later steps.

## [2.13.0] - 2026-11-27

### Changed

- The five anonymous IELTS practice content routes share a budget of 30
  requests per client IP in a 60-second window. Excess requests return
  `429 RATE_LIMITED` with `Retry-After` and `error.retry_after_ms`.

## [2.12.0] - 2026-11-21

### Added

- Speaking `/v2` Question, Part, and Test results include up to three provider-
  ranked `error_priority` entries with rank, group, code, English and
  Vietnamese names, and a Vietnamese reason.

## [2.11.0] - 2026-11-19

### Changed

- Model-generated text in `/v2` Writing and Speaking grading results is
  published as untrusted plain text with a length limit. Feedback, explanation,
  and label fields carry `maxLength` 4000, and a quotation or transcript carries
  `maxLength` 20000, counted in UTF-16 code units. AIHUB removes control
  characters from these fields. Render them as text, never as HTML.
- An AI service response with a text field over its limit, or a body over the
  operation's size limit, is refused as `502 AI_SERVICE_CONTRACT_VIOLATION`.

## [2.10.0] - 2026-11-19

### Added

- `SERVICE_OVERLOADED` is a new `503` refusal. When the AI Services are
  saturated, AIHUB now refuses the lowest-priority requests first, and answers
  them with this code plus `Retry-After` and `error.retry_after_ms`.

## [2.9.0] - 2026-11-18

### Added

- Writing `/v2` grading responses include provider-ranked `error_priority`
  entries for up to three priority errors.

## [1.20.0] - 2026-11-20

### Changed

- `POST /v1/auth/web-sessions/logout` answers `400 INVALID_REQUEST` when the
  request carries a cookie, an `Authorization` header, or a query value
  alongside the body token. The route used to answer a bodyless `204` and
  revoke nothing in that case, which reported a sign-out that never happened.
  A request that carries the token only in the body keeps the existing quiet
  `204` contract for valid, already-revoked, unknown, expired, and malformed
  tokens. `POST /v1/auth/logout` applies the same rule to a presented refresh
  cookie, except that a BFF-forwarded call without the session CSRF token still
  answers the quiet `204` of ADR-0157.

## [1.19.0] - 2026-11-20

### Changed

- Model-generated text in `/v1` Writing and Speaking grading results is
  published as untrusted plain text with a length limit. Feedback, explanation,
  and label fields carry `maxLength` 4000, and a quotation or transcript carries
  `maxLength` 20000, counted in UTF-16 code units. AIHUB removes control
  characters from these fields. Render them as text, never as HTML.
- An AI service response with a text field over its limit, or a body over the
  operation's size limit, is refused as `502 AI_SERVICE_CONTRACT_VIOLATION`.

## [2.8.0] - 2026-11-15

### Changed

- Every `/v2` operation `summary` is now a readable sentence, such as
  `Grade a Writing Task 1 essay`, instead of an operation ID. This reverts the
  ID-style summaries of the five practice content routes in 2.7.1 and renames
  the ID-style summaries of the Writing and Speaking grading routes.
- The generated `HEAD` operations carry `x-internal: true`, so Scalar hides
  them. The routes still answer `HEAD` with the headers of `GET`. Paths,
  parameters and responses are unchanged.

## [2.7.1] - 2026-11-15

### Changed

- The five `/v2` practice content routes publish their operation `summary` as
  the operation ID (`writing.v2.task1.templates`, `writing.v2.task2.templates`,
  `speaking.v2.library`, `listening.v2.tests`, `reading.v2.tests`), matching
  the other `/v2` grading routes. Paths, parameters and responses are unchanged.

## [2.7.0] - 2026-11-14

### Added

- `GET /v2/ielts/writing/task1/templates` and
  `GET /v2/ielts/writing/task2/templates` list Writing Task 1 and Task 2
  templates without authentication. Both accept optional `limit` and `cursor`
  query parameters and return cursor-paginated `data.templates` and
  `data.next_cursor` (ADR-0130, ADR-0168).
- `GET /v2/ielts/speaking/library` lists Speaking library topics without
  authentication, accepting optional `limit` and `cursor` and returning
  cursor-paginated `data.topics` and `data.next_cursor`.
- `GET /v2/ielts/listening/tests` and `GET /v2/ielts/reading/tests` list
  Listening and Reading practice tests without authentication, accepting
  optional `limit` and `cursor` and returning cursor-paginated `data.tests` and
  `data.next_cursor`.
- All practice content responses map upstream fields into canonical snake_case
  schemas and omit author/user identity data.

## [2.6.0] - 2026-11-08

### Added

- `POST /v2/ielts/speaking/grading-jobs` accepts an existing Speaking Audio
  asset and returns a durable job ID; `GET /v2/ielts/speaking/grading-jobs/{job_id}`
  returns its state and terminal result or safe error. Submit accepts an optional
  `Idempotency-Key`; both routes require `speaking.grade` and are `no-store`.

## [2.5.0] - 2026-11-02

### Added

- `/v2/ielts/writing/micro-exercises`,
  `/v2/ielts/writing/long-writing-exercises`, and
  `/v2/ielts/writing/micro-exercises/grade` use the `writing.exercise` scope.
  Exercise error codes are provider-owned informational strings, so clients
  must tolerate new and renamed values. Writing chart uploads also accept the
  `writing.exercise` scope.

## [2.4.0] - 2026-11-01

### Changed

- Speaking `/v2` stored-result GETs and Part/Test aggregation inputs now require
  result IDs previously recorded for the same Organization, exact End-User ID,
  and environment. Unrecorded pre-release results return `404 NOT_FOUND`.

### Added

- `POST /v2/ielts/writing/task1/grade` and `POST /v2/ielts/writing/task2/grade`
  grade Writing on the AI Writing service's v3 pipeline. The request body is the
  `/v1` body; an essay of more than 1,000 words is refused with
  `400 INVALID_REQUEST`. The response is a new shape: `overall_band`, four
  `criteria` entries with their own `errors` and `suggestions`,
  `overall_assessment` (`summary` and `progress`) and `data_micro`. The AIHUB
  budget for these routes is 125 seconds (ADR-0143). `/v1` Writing is unchanged.
- The Writing routes' error responses document these existing codes, which no earlier
  `/v2` route documented: `IDEMPOTENCY_CONFLICT`,
  `AUTH_IDENTITY_UNAVAILABLE`, `AUTH_MFA_ALREADY_ENABLED`,
  `ORGANIZATION_MEMBER_EXISTS`, `ORGANIZATION_OWNER_REQUIRED`,
  `ORGANIZATION_IDENTITY_ISSUER_CONFLICT`, `ORGANIZATION_CREATION_LIMIT_REACHED`
  and `AVATAR_CHANGED`. These codes already exist on `/v1`; no new error code
  was created.

## [2.3.0] - 2026-11-01

### Changed

- `/v2` question results: in `data.criteria.*.diagnostics[]`, `error_codes`,
  `explain_vi`, `improvement` and `improvement_vi` may be `null` for a finding
  the language check could not classify. A real recording returned a `null`
  `error_codes`, which contract 2.2.0 refused with
  `502 AI_SERVICE_CONTRACT_VIOLATION`. Same defect class and acceptance as
  2.1.0 (ADR-0142).

## [2.2.0] - 2026-11-01

### Changed

- `/v2` Part and Test results: `data.meta.total_speaking_seconds` is `null`
  when the graded recordings held no speech. Contract 2.1.0 required a number
  and answered `502 AI_SERVICE_CONTRACT_VIOLATION` for that input. Same defect
  class and same acceptance as 2.1.0 (ADR-0142).

## [2.1.0] - 2026-11-01

### Changed

- `/v2` Speaking results now allow `null` where the AI service has no value.
  `data.meta.test_id` is `null` when the request did not name a test, and on a
  question result `data.meta.part_result_id` is `null` when it did not name a
  Part. On a question result, `data.transcript.stats.word_count` and
  `speaking_seconds` are `null` for a recording without speech. The 2.0.0
  contract required a value and answered `502 AI_SERVICE_CONTRACT_VIOLATION`
  for these requests, so no response was ever returned for them. This widens
  the 2.0.0 response types as a defect fix, accepted by the owner in ADR-0142
  because 2.0.0 was live for under a day with no known consumer.

## [2.0.0] - 2026-11-01

### Added

- `/v2` Speaking: `POST /v2/ielts/speaking/questions/grade`,
  `POST /v2/ielts/speaking/parts/grade`, `POST /v2/ielts/speaking/tests/grade`,
  and `GET` routes that read a stored question, Part, or Test result back.
  A `429` from the AI service now carries `Retry-After` on `/v1` and `/v2`.

### Migration

- Move Speaking grading and result retrieval from `/v1` to `/v2`. `/v1` remains
  available alongside `/v2` and now carries its `Deprecation` and `Sunset`
  headers; Writing and `ielts/speaking/grading-json` remain on `/v1`. The `/v2`
  response is the AI Speaking v2.4 result: it has no `scorability`, `relevance`,
  `pause_count`, `duration_seconds`, `grammar_errors`, `vocabulary_upgrades`,
  `strong_point_vi` or `action_plan_vi`, and `test_type` is `practice` or
  `full_test`.

## [1.18.0] - 2026-11-19

### Added

- `POST /v1/auth/web-sessions/exchange` accepts an optional `client_proof_key`:
  the public JWK (`kty: EC`, `crv: P-256`, `x`, `y`) of a key the Customer Web
  holds. Its first thumbprint is stored with the Web Session, which rejects a
  replacement key until the user signs in again. Bound access tokens carry
  `cnf.jkt` and responses add `dpop_bound: true`; `token_type` remains `Bearer`
  for v1 compatibility. Clients send DPoP after the server enters `verify`.
  Callers that omit the key get an unbound Bearer token. Private keys, invalid P-256 coordinates, another
  curve, or any other member are refused with `INVALID_REQUEST` (`400`). Enable
  `AIHUB_DPOP_MODE=verify` before clients start using the DPoP scheme; `off`
  accepts Bearer only. `enforce` later requires DPoP for Web Session tokens.

## [1.17.0] - 2026-11-19

### Added

- `SERVICE_OVERLOADED` is a new `503` refusal. When the AI Services are
  saturated, AIHUB refuses the lowest-priority requests first, and answers them
  with this code plus `Retry-After` and `error.retry_after_ms`.

## [1.16.0] - 2026-11-15

### Added

- `organization.identity_issuer_released` is available in Organization audit
  event filters and records when an operator releases an issuer.

## [1.15.0] - 2026-11-15

### Changed

- The Writing and Speaking grading operations publish a readable sentence as
  their `summary`, such as `Grade a Writing Task 1 essay`, instead of an
  operation ID.
- The generated `HEAD` operations carry `x-internal: true`, so Scalar hides
  them. The routes still answer `HEAD` with the headers of `GET`. Paths,
  parameters and responses are unchanged.

## [1.14.0] - 2026-11-14

### Removed

- Removed `/v1/listening/tests` and `/v1/reading/tests` in favor of canonical
  `/v2/ielts/...` endpoints (ADR-0168).

## [1.13.0] - 2026-11-14

### Added

- `GET /v1/listening/tests` and `GET /v1/reading/tests` list Listening and
  Reading practice tests without authentication. Both accept optional `page`
  and `pageSize` query parameters and are `no-store`. Per-user counts such as
  `user_attempt_count` show the anonymous view.

## [1.12.0] - 2026-11-10

### Added

- `POST /v1/auth/change-password` lets a signed-in user change their password,
  revoking all other Refresh Token Families and Web Sessions while preserving
  the current session. Success queues a security notification.

## [1.11.0] - 2026-11-09

### Changed

- `/v1/organizations/{organization_id}/api-keys` create now requires
  `allowed_environments` in the request body. The environment a credential is
  bound to is part of its authority, so the caller states it instead of
  receiving a Production default (ADR-0188).

### Added

- `/v1/organizations/{organization_id}/api-keys` responses carry `created_by`
  and `last_rotated_by`, the immutable usernames of the account that created
  the key and of its last rotator. Either is `null` when nobody is recorded,
  and the list reports unknown rather than naming an account.
- Disabling a member or demoting them now returns `handled_api_keys` in the
  mutation response: the active API keys they created or last rotated, so the
  caller reviews or revokes them without a separate lookup. The field is
  absent when the mutation removed no authority.

## [1.10.0] - 2026-11-08

### Added

- `POST /v1/me/avatar/uploads` (Avatar presigned upload creation) now declares `429`. Avatar presigning is bounded per account (ADR-0068
  update): an account may hold 3 open, unconsumed, unexpired upload URLs and
  be issued 10 per rolling hour; a refusal answers `429 RATE_LIMITED`.

## [1.7.0] - 2026-11-02

### Changed

- Writing chart upload routes also accept `writing.exercise` API keys so
  exercise requests can use the existing authenticated chart upload flow.
  `writing.grade` remains supported.

## [1.9.0] - 2026-11-08

### Added

- Cross-site BFF forwarding for the refresh-cookie flow (ADR-0157). When a
  request to `POST /v1/auth/login`, `POST /v1/auth/refresh`, or
  `POST /v1/auth/logout` carries the Customer Web BFF client secret, the route
  requires a CSRF token in `X-AIHUB-CSRF-Token` and the end user's address in
  `X-AIHUB-End-User-IP`; a forwarded login and refresh return a
  `data.csrf_token` bound to the refresh session, and refresh rotation issues a
  new one. A forwarded refresh without a valid token is refused with
  `401 AUTH_REFRESH_TOKEN_INVALID` while the cookie is preserved. Requests
  without the client secret keep the same-site browser contract byte for byte.

## [1.8.1] - 2026-11-07

### Changed

- `/v1` Speaking `grading-json` accepts only the caller's organization-scoped
  audio asset, configured catalog sample objects under `speaking-samples/`, or
  the stable public sample answer URL. Other storage paths are refused with
  `400 INVALID_REQUEST` before dispatch.

## [1.8.0] - 2026-11-05

### Added

- `POST /v1/auth/user-access-tokens/revoke` lets an authenticated user revoke
  one of their User Access JWTs before expiry.

## [1.5.0] - 2026-10-30

### Changed

- The three Speaking audio upload routes (`POST /v1/speaking/audio/uploads` and
  its `refresh` and `complete` steps) now enforce the `speaking.grade` API-key
  scope, and the three Writing chart upload routes
  (`POST /v1/ielts/writing/task1/chart-uploads` and its `refresh` and `complete`
  steps) enforce `writing.grade`. A key without the scope now gets
  `403 FORBIDDEN` on these routes; they accepted any key before. The
  OpenAPI document marks each route with `x-required-scope`, as it does for the
  grading routes.

## [1.6.0] - 2026-11-02

### Added

- `GET /v1/organizations/{organization_id}/audit-events` now returns
  `actor_source` on each event: `authenticated_user`,
  `self_declared_operator`, or `legacy_unknown` for records written before
  actor provenance was recorded.

## [1.4.0] - 2026-10-30

### Changed

- The Organization roster (`GET /v1/organizations/me/members`) now returns pages
  of up to 100 Organizations, ordered by `organization_id`, with a required
  `data.next_cursor` (a string, or `null` on the last page). It accepts optional
  `limit` (1 to 100, default 100) and `cursor` query parameters. A caller with
  fewer than 100 Organizations still gets everything in one response. The
  endpoint now rejects any other query parameter with `400 INVALID_REQUEST`; it
  ignored them before.
- Each Organization in the roster lists its first 100 active members by
  username, as `members`. A new required `member_count` gives the number of
  active members, so a client can tell when the list is cut. The remaining
  members are paginated by `GET /v1/organizations/{organization_id}/members`,
  which owners and admins can read. See
  [#896](https://github.com/AiHub-Ecosystem/aihub-be/issues/896).

## [1.3.0] - 2026-10-30

### Added

- `PUT /v1/organizations/{organization_id}/identity-config` accepts an optional
  `If-Match` header, or `If-None-Match: *`, so a write based on an older read
  is refused instead of replacing a newer configuration. `GET` and `PUT` of
  the identity configuration return a strong `ETag` response header. A request
  without either header behaves as before. See the Integration Guide and
  [#579](https://github.com/AiHub-Ecosystem/aihub-be/issues/579).
- `PRECONDITION_FAILED` (`412`): the stored identity configuration no longer
  matches the `If-Match` or `If-None-Match` the write sent. Nothing was changed.
  It is not retryable; read the configuration again and resend. A malformed
  precondition header answers `400 INVALID_REQUEST`.

## [1.2.0] - 2026-10-30

### Changed

- The Organization membership list (`GET /v1/organizations/{organization_id}/members`)
  and open invitation list (`GET /v1/organizations/{organization_id}/invitations`)
  now return pages of up to 100 rows by default (maximum 500) with
  `data.next_cursor`. Both endpoints accept optional `limit` and `cursor` query
  parameters. See [#276](https://github.com/AiHub-Ecosystem/aihub-be/issues/276).

## [1.1.4] - 2026-10-29

### Changed

- An AI Service answer that rejects AIHUB's own request (HTTP 401 or 403) is
  returned as `503 AI_SERVICE_UNAVAILABLE` with `retryable: true`. It was
  `502 AI_SERVICE_ERROR` with `retryable: false`, which read as a problem with
  your request. An idempotency key used on such a request can be retried once
  the service recovers.
- An AI Service answer asking AIHUB to repeat the request (HTTP 408 or 425) is
  returned as `502 AI_SERVICE_ERROR` with `retryable: true`. It was
  `retryable: false`. No error code is added. See
  [#845](https://github.com/AiHub-Ecosystem/aihub-be/issues/845).

## [1.1.3] - 2026-10-29

### Changed

- The Writing grading fields `question`, `topic`, and `essay` state that their
  `maxLength` counts UTF-16 code units, not code points as a JSON Schema
  validator does by default. A character outside the Basic Multilingual Plane,
  such as most emoji, counts as 2. AIHUB's behavior is unchanged. The
  Integration Guide lists the limits. See
  [#847](https://github.com/AiHub-Ecosystem/aihub-be/issues/847).

## [1.1.2] - 2026-10-29

### Added

- `POST /v1/auth/mfa/enrollment/confirm` documents the `503` answer
  (`AUTH_WEB_SESSION_UNAVAILABLE`) it already returned when the Customer Web
  client secret is not provisioned or the forwarded end-user IP is missing. See
  [#934](https://github.com/AiHub-Ecosystem/aihub-be/issues/934).

## [1.1.1] - 2026-10-29

### Added

- `API_VERSION_RETIRED` (`410 Gone`): the answer to every request under a
  Public API major after the release that retires it. `error.details` names
  `retired_major`, `successor_major`, and `successor_docs`, and a
  `Link: <...>; rel="successor-version"` header points at the successor's
  documentation. No supported major returns it, so no operation in
  `openapi/v1.json` lists it. See [#1367](https://github.com/AiHub-Ecosystem/aihub-be/issues/1367).
- When a major has a published sunset, every response from a route under it,
  AI dispatch routes included, carries the `Deprecation`, `Sunset`, and
  `Link: rel="successor-version"` headers. A route with its own earlier sunset
  keeps it.

## [1.1.0] - 2026-10-27

### Added

- Responses that must not be cached document `Cache-Control: no-store` as a
  response header.

## [1.0.0] - 2026-10-27 — `/v1` baseline

This baseline records the current customer-facing contract, including behavior
that changed before public contract versioning was introduced.

### Changed

- Registration and organization invitation creation return `201 Created` with
  `email_delivery_status: "queued"` after AIHUB durably accepts the email
  request. A temporary email-provider failure no longer turns accepted
  registration or invitation work into a request failure. See [#252](https://github.com/AiHub-Ecosystem/aihub-be/issues/252) and [#290](https://github.com/AiHub-Ecosystem/aihub-be/issues/290).

### Compatibility

- Response object schemas allow unknown properties; clients must ignore fields
  they do not recognize. Request body schemas remain closed.
- AIHUB may add response headers and clients must ignore headers they do not
  recognize. `error.code` and Organization Audit event `action` are open
  response enums; clients must handle values they do not recognize.
