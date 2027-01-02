# AI Writing Assistant, Vocabulary, and Progress Insights v1 contract

Status: Provider request/response evidence and hardening were supplied on 2026-12-31 for Dev revision `9455263`. The hardening reached Production on 2027-01-02 (revision `cf82d157`, then `b5507a29` with the vision-model error codes), with Production evidence for [Progress Insights](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8304906215) and [Task 1 image fetching](https://github.com/AiHub-Ecosystem/aihub-be/issues/376#issuecomment-8305624518). The checked-in captures are still the Dev ones.

Owner: AI Writing service. Consumer: AIHUB Public API v2.

Provider source: AI Writing document `v1.1`, dated `2026-12-31`; written answers and scrubbed captures are in [AIHUB issue #2736](https://github.com/AiHub-Ecosystem/aihub-be/issues/2736#issuecomment-8259587252). The hardening change is [provider PR #38](https://github.com/AiHub-Ecosystem/api-ielts-writing/pull/38), merged to Dev as `9455263`. Production ingress and UUIDv5 history checks in the reply covered `master@ad52e58`; they do not prove that the new Dev behavior is deployed there.

Scrubbed synthetic Dev captures are checked in under `test/fixtures/ai-writing/*capture.json` for each endpoint's success and representative error, plus Progress no-data and history results. They contain synthetic identities and no credentials. The capture set is linked to the source comment above.

## 1. Operations and AIHUB public decisions

The provider API version is `v1` for all five routes. AIHUB publishes these as additive operations in the already-supported Public API `/v2` (ADR-0127); this does not create a new API major.

| AIHUB operation                                       | Provider operation              | Scope                | Identity | Metering / idempotency | AIHUB / edge deadline |
| ----------------------------------------------------- | ------------------------------- | -------------------- | -------- | ---------------------- | --------------------- |
| `POST /v2/ielts/writing/assistant/task1`              | `POST /writing-assistant-task1` | `writing.assistant`  | user     | model / required       | 105s / 115s           |
| `POST /v2/ielts/writing/assistant/task2`              | `POST /writing-assistant-task2` | `writing.assistant`  | user     | model / required       | 95s / 105s            |
| `POST /v2/ielts/writing/vocabulary-suggestions/task1` | `POST /vocab-suggestion-task1`  | `writing.vocabulary` | user     | model / required       | 105s / 115s           |
| `POST /v2/ielts/writing/vocabulary-suggestions/task2` | `POST /vocab-suggestion-task2`  | `writing.vocabulary` | user     | model / required       | 95s / 105s            |
| `GET /v2/ielts/writing/progress-insights`             | `GET /progress-insights`        | `writing.progress`   | user     | model / none           | 85s / 95s             |

The POST routes require AIHUB's existing durable `Idempotency-Key` behavior and retain completed response replays for 24 hours, scoped to the Organization and End-User. A first dispatch consumes the standard model-operation quota and is metered once; a completed replay does not dispatch or charge again. Writing itself has no idempotency key or response cache. A timeout after dispatch has an uncertain provider outcome; AIHUB must not automatically dispatch again.

The three scopes above are new persisted API-key scope values. ADR-0128 requires values to be read before they are written. The implementation must preserve that reader-first rollout; do not start issuing keys with these scopes in the same release that first teaches N-1 to accept them.

Progress Insights remains a public GET because it is a read operation in #2739. It is still model-metered: every request with history can invoke a new LLM call and cost money. Repeated GETs are not deduplicated. The current operation catalog models GET as non-dispatch and non-metered; #2739 must add catalog/dispatch support for a model-metered GET (or return for an explicit public-method decision) before implementation. Do not bypass the operation catalog.

Each POST uses a 256 KiB public request ceiling; Progress has no request body. All five use a 256 KiB downstream response ceiling, matching the existing Writing response limit. AIHUB validates and bounds all returned strings with the existing model-text policies (4,000 UTF-16 units for generated text; 20,000 for learner-derived quote/text where applicable), sanitizes untrusted text, and treats a response outside schema or bounds as `AI_SERVICE_CONTRACT_VIOLATION`.

## 2. Identity and provider authentication

AIHUB derives all identity from its authenticated `RequestContext`; caller headers or body fields cannot choose Organization or End-User identity. AIHUB sends exactly one copy of each forwarded identity header.

- All four Assistant/Vocabulary calls require `X-AIHUB-Organization-Id`; the User ID and identity mode are optional at the provider. AIHUB's Public API operations still require user identity and always construct the three headers from the resolved context; none come from caller input.
- Progress Insights requires both `X-AIHUB-Organization-Id` and `X-AIHUB-User-Id`. The identity mode is optional at Writing and defaults there to `declared_id`; AIHUB sends the resolved mode from context.
- The provider accepts End-User IDs of 1–256 visible ASCII characters, without spaces, control characters, or non-ASCII; identity mode, when supplied, is case-sensitive `signed_assertion` or `declared_id`.
- Use the same deterministic UUIDv5 Organization ID already used by AIHUB's Writing v3 grading adapter for these calls, especially Progress reads. The provider states it reads the same `student_submissions.organization_id` used by v3 grading and has no mapping between UUIDv5 and `org_...`. Do not switch the namespace or format in this integration.
- Writing ignores `Authorization` whenever any `X-AIHUB-*` header is present. It never falls back to a valid WISPACE Bearer token for an untrusted header-authenticated request. AIHUB relies on the provider's trusted-proxy and egress allowlists; do not treat a bearer token as a substitute for those controls.
- Duplicate identity headers and malformed or missing required identity values return `400 invalid_request`. The ingress guard runs first: an untrusted source or invalid source-IP assertion returns `403 forbidden`; missing/invalid allowlist configuration returns `503 service_unavailable`.
- The provider intentionally omitted the exact Production egress CIDRs from the public issue. Confirm the configured values through the private ops channel before enabling calls.

## 3. Requests

Unknown public request properties are rejected. No public request includes provider identity headers or an End-User ID.

| Operation                            | Public request fields and bounds                                                                                                                                                | Provider mapping                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Assistant Task 1 / Vocabulary Task 1 | `question` 1–4,000 chars; `image_url` HTTPS URL, at most 2,000 chars, no userinfo or non-default port; `topic` 1–200 chars; `level` 1–100 chars. Text fields must not be blank. | `question`, `url = image_url`, `topic`, `level` |
| Assistant Task 2 / Vocabulary Task 2 | `question` 1–4,000 chars; `topic` 1–200 chars; `level` 1–100 chars. Fields must not be blank.                                                                                   | `question`, `topic`, `level`                    |
| Progress Insights                    | No body. Optional `task_type`: `task_1` or `task_2`; optional `limit`: integer 1–50, default 20.                                                                                | Same query names and values                     |

Task 1 URL validation follows accepted [ADR-0084](../../adr/0084-writing-task1-public-image-fetch-boundary.md) as amended by [ADR-0102](../../adr/0102-writing-task1-image-url-shape-check.md): AIHUB accepts HTTPS URLs up to 2,000 characters, rejects userinfo, non-default ports, IP literals, single-label/internal hostnames, and does not resolve DNS names. Other DNS hostnames remain unrestricted. Writing fetches only anonymous HTTPS images, checks all IPv4/IPv6 answers, pins a validated public address, refuses redirects, validates raster magic bytes, and caps the streamed image at 10 MiB and the whole fetch at 10 seconds. Any fetch/validation failure returns `422 image_unreadable`; it does not call the model. These controls are in Production since 2027-01-02 (#376). The URL must not depend on credentials or an expiring signature.

## 4. Success response schemas

Provider success responses include root `success`, `data`, `usage`, and `metrics`; Progress also includes a root `message`. AIHUB publishes the standard `{ data, meta }` envelope. Its `data` is an AIHUB-owned snake_case schema derived from the captured operation schema; it does not include provider root `success`/`message`, `usage`, `cost`, or `metrics`.

- Assistant Task 1 `data`: `task`; `analyze_question.task_description` (chart_type, topic, unit_measurement, time_period, verb_tense); `analyze_question.task_suggestion` (overall_trends[], key_data_points[], significant_changes[]); `analyze_question.jobs_to_be_done` (question_requirement, key_activities[], band_guidance[]); and `sample` with `paragraph_1_introduction`, `paragraph_2_overview`, `paragraph_3_first_main_feature`, and `paragraph_4_second_main_feature`.
- Assistant Task 2 `data`: `task`; `question_analysis.task_description` (context_reason, main_subject, essay_type); `question_analysis.task_suggestion` (viewpoint_1, viewpoint_2); `question_analysis.jobs_to_be_done` (key_activities: introduction, body_paragraph_1, body_paragraph_2, conclusion; band_guidance[]); and `sample`. The sample has `introduction` with `huong_dan` and two sentence details; `body_1` and `body_2` each have a topic sentence plus two supporting ideas; `conclusion` has `huong_dan` and two sentence details. A sentence detail has `muc_dich` and `vi_du`; a supporting idea has `chu_de`, `vi_du_cu_the`, and `mo_rong`. The source provider keys are `QuestionAnalysis`, `Context-Reason`, `Viewpoint#1`, etc.; the public keys above are the normalized names.
- Vocabulary Task 1 `data`: `vocabulary_cards.chart_specific_vocabulary[]` entries with word, type, cefr_level, meaning, chart_function, example; and `vocabulary_cards.trend_collocations[]` with phrase, type, cefr_level, meaning, chart_function, example.
- Vocabulary Task 2 `data`: `vocabulary[]` entries with word, type, cefr_level, meaning_vi, similar_words[], example_sentence; and `collocations[]` with phrase, type, cefr_level, meaning_vi, example_sentence.
- Progress Insights with history `data`: `current_essay` ({essay_id, question, task_type, graded_at, sequence_number}), `analysis_scope` ({total_graded_essays, baseline_window, baseline_sample_size, trend_min_sample, weakness_window}), `score_summary` ({current_overall, baseline_overall, delta_overall, change, trend, trend_basis}), `historical_comparison[]` ({criterion, display_name, current_score, baseline_score, delta, change, trend}), `timeline[]` ({essay_id, graded_at, scores: {OVERALL, TR_TA, CC, LR, GRA}, is_current, is_outlier}), `trend_details[]` ({criterion, sample_size, classification, excluded_essay_ids[]}), `weaknesses[]` ({weakness_id, title, criterion, lifecycle, academic_priority, rank, occurrence_count, window_size, frequency, consecutive_absent_count, evidence[]}), and `progress_summary` ({headline, insights[], grounding_note}). Scores/frequencies are numbers, counts are integers, IDs/labels/text are strings; trend/change/classification and lifecycle fields use the enums in the linked provider schema. Provider query limit bounds timeline to at most 50 entries. A successful empty query is a separate `NO_DATA` variant: `status`, `user_id`, `task_type`, `total_graded_essays`, null `current_essay` and `score_summary`, `analysis_scope`, empty `historical_comparison[]`, `timeline[]`, `trend_details[]`, and `weaknesses[]`, plus `progress_summary` ({headline, insights[], grounding_note}).

AIHUB validates the complete captured shapes against strict operation schemas before publishing them. The checked-in captures pin observed field names and examples; fields added by the provider do not become public automatically. Public response object schemas remain extensible per ADR-0127, but AIHUB only adds a field to its owned schema through a reviewed compatible contract change.

Provider Assistant/Vocabulary schemas are strict structured-output models: every declared field is required and non-null, and undeclared fields are forbidden. Their source model names are `WritingAssistantTask1Strict`, `WritingAssistantTask2Strict`, `VocabSuggestionTask1Strict`, and `VocabSuggestionTask2Strict` in the provider's [`schemas/structured_output_schemas.py`](https://github.com/AiHub-Ecosystem/api-ielts-writing/blob/315af1a53e0ef323e5423a3e199112880948d440/schemas/structured_output_schemas.py) at PR #38's head. The Progress success model is `ProgressInsightsResponse` in [`schemas/progress_schemas.py`](https://github.com/AiHub-Ecosystem/api-ielts-writing/blob/315af1a53e0ef323e5423a3e199112880948d440/schemas/progress_schemas.py); no-data is a separate envelope with nullable `current_essay` and `score_summary`. The captures in this directory are the checked-in source evidence; they do not replace the provider model definitions.

## 5. Error contract

Provider error body: `{ success: false, status_code, error_code, message, detail, details }`. AIHUB never forwards provider message/detail/details or raw model/provider diagnostics.

| Provider status / code                   | AIHUB public behavior                                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 400 `invalid_request`                    | `INVALID_REQUEST`                                                                                                       |
| 401 `unauthorized`, 403 `forbidden`      | `AI_SERVICE_UNAVAILABLE` for provider auth/trust misconfiguration                                                       |
| 402 `payment_required`                   | `AI_SERVICE_ERROR`; provider says this is its legacy JWT quota path and is not used by AIHUB header-authenticated calls |
| 404 `not_found`, 405 `error`             | `AI_SERVICE_ERROR`                                                                                                      |
| 422 `image_unreadable`                   | `INVALID_REQUEST`                                                                                                       |
| 429 `rate_limited`                       | `AI_SERVICE_THROTTLED`; preserve `Retry-After`                                                                          |
| 500 `internal_error`, 502 `bad_gateway`  | `AI_SERVICE_ERROR`                                                                                                      |
| 503 `service_unavailable`                | `AI_SERVICE_UNAVAILABLE`                                                                                                |
| 504 `gateway_timeout`                    | `AI_SERVICE_TIMEOUT`                                                                                                    |
| Invalid JSON or schema in a provider 200 | `AI_SERVICE_CONTRACT_VIOLATION`; never success with hidden parse-error fields                                           |

The provider removed `raw_output`, `error_detail`, and `parsing_error` fallbacks. Parse/schema failures are `502 bad_gateway` with a generic message. The provider reports `429` with `Retry-After`. Its Production Nginx body ceiling is 50 MiB, but the provider supplied no 413 body/error-code contract or capture. AIHUB's 256 KiB request ceiling prevents this integration from reaching that edge case; do not invent a provider 413 envelope.

## 6. Provider limits, timeouts, and retry policy

- Task 1 requests: maximum question 4,000, topic 200, level 100, URL 2,048 chars; public AIHUB URL ceiling is stricter at 2,000 chars. Task 2 uses the same text limits without an image URL. JSON request sizes are approximately 6.5 KiB (Task 1) and 4.5 KiB (Task 2).
- Provider Production Nginx reports `client_max_body_size 50M` and `proxy_read_timeout 300s`. Those edge settings do not override each endpoint's application deadline below.
- Assistant/Vocabulary Task 1 output cap: 8,196 model tokens; deadline 100 seconds total (10-second image fetch plus 90-second model deadline). Task 2 output cap: 8,196 tokens; 90-second model deadline.
- Progress query returns at most 50 timeline entries; summary cap 2,048 model tokens. The 30-second DB command timeout and 45-second summary timeout run in sequence. On 2027-01-01 the provider added a hard 60-second deadline around both, which answers `504 gateway_timeout`. It is in Production since 2027-01-02, and AIHUB's 85-second budget covers it.
- AIHUB's 256 KiB response cap is above the provider's stated approximate maxima (32–64 KiB for Assistant/Vocabulary; 64–128 KiB typical for Progress). Model text is sanitized and bounded before it reaches the public response.
- Never auto-retry 400, 401, 402, 403, 404, 405, or 422. For all five operations, do not auto-retry after a dispatched request on 500, 502, 504, or an ambiguous timeout: the provider may have completed and billed the model call. A completed AIHUB POST idempotency replay returns the stored result without another provider call. A fresh explicit request can still incur another provider charge.
- Provider says bounded retry is safe only before dispatch, on 503 before model work, or on 429 with `Retry-After` (at most one retry). Progress 503 caused by DB outage is before the model call. AIHUB may use at most one bounded retry for 503/429; do not retry any other dispatched failure.
- The provider reports its OpenRouter SDK client uses the SDK default `max_retries=2` within its endpoint deadline. This is provider-internal behavior; AIHUB adds no retry after an uncertain model dispatch, except the explicitly safe one-retry cases for provider `503` and `429` above.
- AIHUB calls `GET /progress-insights` only. Do not call the legacy POST: its non-empty mode accepts a body `userId` that differs from the identity header and does not read the Progress database.

## 7. Progress data and isolation

Progress reads directly from `ielts_writing_db` tables `student_submissions`, `grading_sessions`, `prompts`, and `submission_errors`, with every query filtered by both `(organization_id, user_id)`, graded status, and optional task type. There is no response cache. A query that succeeds with no rows is `200` with `data.status = NO_DATA`; a missing pool or connection/query failure is `503 service_unavailable`.

Graded essays and weakness history are retained indefinitely until on-demand erasure. Derived Progress reports are computed per request and not persisted. The provider says its erasure route hard-deletes scoped Writing records across five tables and anonymizes usage-log user IDs while retaining accounting. Host/provider backup snapshot retention is unknown.

**Cross-Organization reads:** Org B reading an End-User ID that only Org A has data for gets `200 NO_DATA`, the same answer as a learner with no essays (Dev capture, 2026-12-31). The provider [confirms](https://github.com/AiHub-Ecosystem/aihub-be/issues/2739#issuecomment-8286651560) this is the intended Production behavior. [ADR-0140 decision 3](../../adr/0140-tenant-identity-is-the-organization-and-end-user-id-pair.md), amended 2027-01-02, allows it for an aggregate read. The provider's [Production capture](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8304906215) of 2027-01-02 shows the same: the first Organization reads one essay, the second Organization and another End-User get `NO_DATA`, and the first Organization's result is unchanged afterwards. Grading writes and Progress reads use the same Organization value from the identity header.

Provider usage logs include model, token/cost, latency and status. Rows carry the Organization ID since 2026-12-22; [section 6 of the v3 grading contract](ai-writing-grading-v3.md) covers older rows. Retention is not stated; backup retention is also unknown. Keep usage/cost/metrics internal.

## 8. Evidence and release gates

- 12 checked-in captures cover success/error for each of the five provider endpoints, plus Progress no-data, populated history, and cross-Organization no-data. All were captured on Dev revision `9455263`; the Prod request denial capture on `ad52e58` is only ingress evidence, not a new-operation success.
- Provider unit suites reported 67 image-fetch tests and 26 contract tests passing in PR #38. These are provider-reported results, not AIHUB test results.
- Keep #2736 open until the AIHUB contract is recorded and public choices are reflected in the dependent implementation specs.
- For #2737 and #2738, the image-fetch gate (#376) was met on 2027-01-02. Before customers get live traffic, the provider still owes the Production evidence [requested in #2736](https://github.com/AiHub-Ecosystem/aihub-be/issues/2736#issuecomment-8280296165): a `200` capture for each Task 2 route and the `400` for a duplicate `X-AIHUB-Organization-Id`.
- The provider gate for #2739 was met on 2027-01-02: Production pair isolation and the 60-second deadline. #2739 still needs AIHUB's own design for a model-metered GET in the operation catalog. What is left of #1456 for Writing concerns practice sessions, not Progress.
