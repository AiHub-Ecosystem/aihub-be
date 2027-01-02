# AI Writing grading provider contract v3

Status: Request, headers, errors and business response verified against the AI
Writing team's integration document v3.1 (2026-10-30), two real captures
(2026-11-01) and probes of the provider's Test and Production environments
(2026-11-01). On 2026-12-21 Writing supplied a Dev deletion capture and updated
storage and header statements in [issue #1456](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456).
Those statements and the captured responses are recorded below. Writing's
2027-01-01 reply on the same issue updates section 6, which lists what is proven
for Production and what is still open.

Owner: AI Writing service. Consumer: the AIHUB gateway, for Public API `/v2`
(ADR-0143). `/v1` Writing keeps using the v1 contract
([ai-writing-grading-v1.md](ai-writing-grading-v1.md)).

Fixtures: `test/fixtures/ai-writing/grade-v3-task1.{request,response}.json` and
`grade-v3-task2.{request,response}.json`. Redacted telemetry captures are in
`grade-v3-task{1,2}.telemetry.capture.json`; they contain no essay and no
provider text. Each task was captured once. Dev response captures for
`data.error_priority` were added on 2026-11-17 in
`grade-v3-task{1,2}-error-priority.capture.json`.

The provider's document also holds test credentials and a sample token. They are
not copied here or anywhere in this repository.

## 1. Scope and endpoint ownership

| Public AIHUB operation               | Provider operation                | Request |
| ------------------------------------ | --------------------------------- | ------- |
| `POST /v2/ielts/writing/task1/grade` | `POST /v3/grading-feedback-task1` | JSON    |
| `POST /v2/ielts/writing/task2/grade` | `POST /v3/grading-feedback-task2` | JSON    |

The base URL is the same origin AIHUB already uses for `/v1` Writing
(`DOWNSTREAM_AI_WRITING_URL`). The provider's micro-exercise operations are
documented separately in the [AI Writing exercise provider contract v2](ai-writing-exercises-v2.md),
tracked in #1454.

## 2. Authentication and identity

- AIHUB sends three headers on every v3 call: `X-AIHUB-Organization-Id`,
  `X-AIHUB-User-Id` and `X-AIHUB-User-Identity-Mode`
  (`signed_assertion` or `declared_id`). Writing's 2026-12-21 clarification
  says that `AUTH_MODE=header_only` or any `X-AIHUB-*` header selects header
  authentication. In that mode the Organization header is required; a missing,
  blank or malformed required header answers `400 invalid_request` naming the
  header. Stateful routes also require the User ID. A stateless route may omit
  User ID only when identity mode is omitted too. With Organization and User ID
  present but mode omitted, Writing defaults the mode to `declared_id`.
- When all three `X-AIHUB-*` headers are absent, Writing uses its separate
  legacy authenticated direct-JWT flow and substitutes the all-zero UUID for
  Organization. That flow is not the AIHUB header-authenticated path; AIHUB
  continues to send all three headers.
- **`X-AIHUB-Organization-Id`.** A probe on 2026-11-01 (09:19 UTC) showed that
  both the Test and the Production environment rejected an `org_...` ID and
  accepted only a 36-character UUID. AIHUB therefore sends a UUIDv5 of its
  Organization ID in a fixed namespace (ADR-0143 decision 13). The provider
  states in writing (2026-11-01, #1457 question 1) that v3 now accepts
  `org_[A-Za-z0-9_-]{1,60}` as well, case-sensitively, and a UUID (normalized to
  lowercase), and that `org_...` is the permanent first-class format. This has
  not been probed since. Until it is, and until the owner decides to switch,
  AIHUB keeps sending the UUIDv5: the provider keys a learner's history by the
  value it receives, so changing the value starts every learner's `Progress`
  again.
- **`X-AIHUB-User-Id`** is 1 to 256 visible ASCII characters (no spaces, control
  characters or non-ASCII). **`X-AIHUB-User-Identity-Mode`** is
  `signed_assertion` or `declared_id`.
- A present identity header that is blank, over-long or malformed answers `400
invalid_request` naming the header. The provider states that it never falls
  back to another user, a default account or a shared bucket (#1457 question 3).
- The provider identifies the caller by the three headers. It states that with
  all three present nothing else is required: the `Authorization` bearer token
  is optional and not evaluated, and no client id or secret is needed (#1457
  question 2). AIHUB sends no bearer token, as for `/v1` (ADR-0289). A
  request with neither the three headers nor a valid bearer token answers `401
unauthorized`.
- Provider credentials, essays and raw provider bodies must not be logged or
  returned in errors.

## 3. Request contract

AIHUB maps its public request to the provider body. Unknown public fields are
invalid.

| Provider field | Task 1                       | Task 2                       |
| -------------- | ---------------------------- | ---------------------------- |
| `question`     | `question`                   | `question`                   |
| `topic`        | `chart_type` (Task 1 only)   | `topic`                      |
| `url`          | `image_url` (HTTPS)          | not sent                     |
| `essay`        | `essay` (1000 words at most) | `essay` (1000 words at most) |

The provider refuses an essay of more than 1000 words with `413`. AIHUB refuses
it first with `INVALID_REQUEST`.

## 4. Response contract

The body is `{ success, data_micro, data, usage, metrics }`.

- `data.overall_band`, `data.evaluation` (four criteria keyed
  `1_task_achievement` or `1_task_response`, then `2_coherence_cohesion`,
  `3_lexical_resource`, `4_grammatical_range_accuracy`) and
  `data["Overall Assessment"]` with `Summary` (`Overall`, `Detail[]`, `CTA`) and
  `Progress` (`status`, `error_recur[]`, `error_impro[]`, `error_new[]`).
- Each criterion has `band_score`, `band_reason`, `strengths[]`,
  `areas_for_improvement[]`, `errors[]` (`quote`, `error_codes`, `error_name`,
  `explanation`, `improved_version`), `suggestions[]` (`quote`, `explanation`,
  `improved_version`) and `feedback_detail[]`.
- `data_micro` is `{ criterion: { code: { prompt, question_type, comments[] } } }`,
  `{}` when there is no error. The 48 error codes are `TA01–06`, `TR01–08`,
  `CC01–08`, `LR01–07` and `GRA01–19`.
- Both v3 grading responses include `data.error_priority`, a list of at most
  three provider-ranked Writing priority errors. Each entry has `rank` (1–3),
  `group` (`task_achievement_response_coherence_cohesion`, `lexical_resource`
  or `grammatical_range_accuracy`), `code`, `name_en`, `name_vi` and
  `reason_vi`. The error code remains an open string. An empty list means no
  priority was selected; omission or a malformed entry violates the response
  contract. Additional provider fields on an entry are ignored and not published.
- `data.coT`, `data.task`, `usage` and `metrics` are not published. AIHUB reads
  `usage` and `metrics` for metering only.

`error_codes` is a single string in both captures. The provider confirms that an
error response carries one `error_code` string, never several (#1457 question
4). An element shape for the `Progress` lists other than strings is not in the
captures.

The provider states that the v3 response schema is frozen, that future changes
only add optional fields, and that a breaking change gets a written notice at
least 30 days ahead (60 days for an architectural overhaul), ships under a new
major version such as `/v4`, and runs next to `/v3` for at least 6 months
(#1457 question 11).

## 5. Errors

Error body: `{ success: false, status_code, error_code, message, detail,
details }`. AIHUB reads `error_code`, never forwards `message`, and maps:

| Provider | `error_code`        | AIHUB error                                                                              |
| -------- | ------------------- | ---------------------------------------------------------------------------------------- |
| 504      | `gateway_timeout`   | `AI_SERVICE_TIMEOUT`                                                                     |
| 413      | `payload_too_large` | `INVALID_REQUEST`                                                                        |
| 422      | `image_unreadable`  | `INVALID_REQUEST`                                                                        |
| 429      | `rate_limited`      | `AI_SERVICE_THROTTLED` (default status mapping)                                          |
| other    | any                 | the default status mapping (`AI_SERVICE_ERROR`, `AI_SERVICE_UNAVAILABLE` for 401 or 403) |

The provider gives up after 120 seconds. The AIHUB budget is 125 seconds and the
edge allows 135 (ADR-0143). The provider supplied the body of its `504`
(2026-11-01, #1457 question 5): `success: false`, `status_code: 504`,
`error_code: "gateway_timeout"`, a message that the grading pipeline timed out
after 120 seconds, the same text in `detail`, and `details: null`. It is not
stored as a fixture: it is a description from the provider, not a capture
AIHUB took.

Every `error_code` the provider says the two grading endpoints can return:
`invalid_request` (400), `unauthorized` (401), `payment_required` (402, only in
the provider's legacy token mode), `not_found` (404), `payload_too_large` (413,
essay over 1000 words), `image_unreadable` (422, Task 1 chart URL missing,
invalid or unreadable), `unprocessable_entity` (422), `rate_limited` (429, with
`Retry-After`), `internal_error` (500), `bad_gateway` (502) and
`gateway_timeout` (504). AIHUB maps the ones in the table above and takes the
default status mapping for the rest.

## 6. Stored data, retention and v1

Writing's 2026-12-21 statements and the scrubbed Dev run in #1456 replace the
earlier provider description below. The capture is
`test/fixtures/ai-writing/v3-privacy-erasure-dev.capture.json`; it contains
synthetic identities and a redacted Authorization value.

| Store                          | Provider-stated data and scope                                                                                                                                                                                                                    | Retention and deletion                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writing micro-session database | Session ID, writing task, criterion, error code and timestamps; exercise items, references and generated JSON child rows. Scoped by Organization and User headers.                                                                                | No TTL. Hard-delete by Organization/User pair; deletion returns `503` while a generation lease is active.                                                   |
| `ielts_writing_db`             | Essays, grading results, errors, weakness history and user profile, keyed by `(organization_id, user_id)`.                                                                                                                                        | No TTL. Hard-delete dependency-safe by the pair.                                                                                                            |
| `llm_system_db.llm_usage_logs` | Endpoint, model, user ID, call ID, counts, cost, latency and status; provider says it contains no essay, exercise or reference content. Since 2026-12-22 the table has a nullable `organization_id`, and new rows carry it. Older rows have none. | Deletion filters by the pair, sets `user_id` to `erased` and keeps aggregates, so it does not reach rows without an Organization. Retention was not stated. |
| Task 1 chart cache             | Image URL keyed cache; provider states it holds no personal data.                                                                                                                                                                                 | No TTL was stated.                                                                                                                                          |

Writing's [2027-01-01 reply](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8286651029)
reports the following. AIHUB compared it with the provider's source on
2027-01-02 and sent no request of its own.

Production, revision `a4d488665b66b7f3b0ac0b36a49e704c467b1a29`:

- A practice-session request that reuses another Organization's `session_id`
  answers `404 not_found`. The `403` recorded earlier is gone. The scrubbed
  Production capture is in the reply.
- Deletion covers practice sessions, exercises with their answer keys and
  references, Long Writing replays, essays, grading results, errors, weakness
  history and the user profile. It answers `200 deleted` or
  `200 already_absent` only when every store is drained. Incomplete work
  answers a retryable `503`: `generation_in_progress`, `erasure_incomplete` or
  `service_unavailable`. The captures supplied for this revision hold no graded
  essay.
- Deleting a pair in Production left the same synthetic pair's Dev practice
  session intact. The reply names separate practice and telemetry databases for
  each environment, but not the database that holds graded essays.

Released to Production on 2027-01-02, revision
`cf82d1570beb91bee4aece07576ad13ecff48bf8`
([provider reply](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8304906215)):

- **Pair-scoped `session_id`.** The key is `(organization_id, user_identity, session_id)`, so the same
  `session_id` under another pair starts an independent session instead of
  answering `404`. ADR-0140 decision 3, as amended, allows this. The `404`
  above no longer describes practice sessions. The provider
  [checked this on Production](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8309617263)
  on 2027-01-02 with revision `b5507a29de0f6c09548e30297d96143bd198507a` and
  `POST /v3/create-micro-exercise`. Organization B reused Organization A's
  `session_id` and End-User ID and got a different exercise. Organization A then
  got its first exercise again, and erasing Organization A left Organization B's
  session in place. The reply gives a summary of each answer, not the full body.
- **Telemetry rows without an Organization.** A one-time script set their
  `user_id` to `erased` instead of guessing an Organization. The provider reports
  that it ran on Production and that no such row with a raw user ID is left.
- **Graded essays.** The cleanup after the capture deleted one graded essay with
  its result for the synthetic pair.

Writing reports `DELETE /v1/privacy/user-data` is deployed on Production in
commit `b96d6d70ffd64223dec2a0f3746968d67e43ecee` (2026-12-20), and its separate
`PRIVACY_ERASURE_TOKEN` is configured in its environments. The request uses
`Authorization: Bearer <dedicated erasure credential>` and the three identity
headers. The Dev capture returned `200 deleted` for one session, three
exercises and one telemetry record, followed by `200 already_absent` with zero
counts on repeat. The captured exchange has no private token. Writing states
that a missing bearer answers `401 unauthorized`; a raw credential-failure
fixture was not supplied. AIHUB has not recorded an end-to-end call from its
own Dev runtime here.

- **Provider `/v1`:** stays available until AIHUB has moved all traffic to v3,
  and for one more month after that. It is removed only after that month ends
  without blocking issues.

The 2026-11-01 provider statements about Organization UUIDs and the change to
the accepted `org_...` format remain unprobed; AIHUB continues to send its
UUIDv5 Organization ID until that compatibility change is verified and the
owner decides to switch.
