# AI Speaking grading service contract v1

> Withdrawn on 2027-01-02: the provider removed both operations and will not
> restore them (section 11). The text below is the historical contract. Use the
> provider's v2 grading operations.

Status: Core grading contract approved; redacted live capture and normalized
contract approved by the AI Speaking service owner and WISPACE on 2026-09-14.
Provider telemetry fields appeared in its live OpenAPI document and a direct
production smoke with synthetic audio returned token usage and processing time
on 2026-10-07. AIHUB production metering verification remains pending.

Owner: AI Speaking service. Consumer: the AIHUB gateway.

Sources: the AI Speaking `API_Grading.md` v1.0.0 / OpenAPI 3.1 contract, the D2
implementation contract, the redacted live capture in
`test/fixtures/ai-speaking/grading.response.json`, and the telemetry-only
production capture in `test/fixtures/ai-speaking/grading.telemetry.capture.json`.
The approved capture is the evidence boundary for live compatibility; raw
audio, credentials, and AI Speaking service response bodies remain excluded.

## 1. Scope and endpoint ownership

The AI Speaking service exposes two synchronous grading transports:

| AI Speaking service operation        | Content type          | Role                                          |
| ------------------------------------ | --------------------- | --------------------------------------------- |
| `POST /api/v1/speaking/grading`      | `multipart/form-data` | Primary audio-file path; proxied by AIHUB D2. |
| `POST /api/v1/speaking/grading-json` | `application/json`    | Audio-URL fallback; proxied by AIHUB D2.      |

AIHUB exposes `POST /v1/ielts/speaking/grading` and
`POST /v1/ielts/speaking/grading-json`. The future public
`POST /v1/speaking/grade` asset/job operation is a separate asynchronous
contract and is not part of this document.

## 2. Authentication and trust boundaries

- Every AI Speaking service request requires `x-client-id` and `x-secret-key`.
- AIHUB reads those values from environment-specific secret management and
  sends them server-side. They must never be request fields, browser values,
  logs, fixtures, or public errors.
- The AI Speaking service owns credential validation and rotation. AIHUB owns
  the outbound configuration used to call the AI Speaking service; neither side should persist the
  secret in ordinary business data.
- AIHUB sends `X-AIHUB-Organization-Id`, `X-AIHUB-User-Id`, and
  `X-AIHUB-User-Identity-Mode` from its authenticated Organization and resolved
  User Identity. These trusted service headers supplement the v1 `user_id`
  body field; provider v1 keeps that field for compatibility. The provider
  trusts these values only on requests authenticated with AIHUB's provider
  credentials. A customer cannot supply or override the downstream identity
  headers.
- `user_id` is required by the AI Speaking service, but AIHUB derives it from the
  End-User ID in `X-User-Identity`. It is signature-verified only for
  Organizations with an active identity configuration; otherwise it is a
  Declared User ID the Organization asserts (ADR-0053). A client-supplied body
  field must not override it.

## 3. Multipart request contract

`POST /api/v1/speaking/grading` accepts exactly one audio file and the fields
below. Unknown or duplicate fields are invalid.

| Field         | Type    | Required | Contract                                                                  |
| ------------- | ------- | -------- | ------------------------------------------------------------------------- |
| `audio`       | file    | yes      | `wav`, `mp3`, `m4a`, `webm`, or `ogg`; 100 bytes minimum, 25 MiB maximum. |
| `user_id`     | string  | yes      | End-User ID supplied by AIHUB; verified only in signed mode.              |
| `part`        | integer | yes      | `1`, `2`, or `3`.                                                         |
| `question_id` | string  | yes      | Non-empty question-bank identifier.                                       |
| `prompt_text` | string  | no       | Prompt used for relevance analysis; provider default is `null`.           |
| `test_type`   | string  | no       | `Practice` (default) or `Full-test`.                                      |
| `test_code`   | string  | no       | Correlates questions in one full test; provider default is `null`.        |
| `transcript`  | string  | no       | Existing transcript; provider default is `null`.                          |

The AI Speaking service must treat the audio bytes and text fields as untrusted input,
enforce the stated limits, and return a documented 4xx response rather than a
successful body when validation fails.

## 4. JSON audio-URL fallback

`POST /api/v1/speaking/grading-json` uses the same metadata as the multipart
operation but replaces `audio` with `audio_url`. AIHUB exposes this operation at
`POST /v1/ielts/speaking/grading-json` after validating an approved URL:

```json
{
  "user_id": "verified-by-aihub",
  "part": 1,
  "question_id": "p1_hometown",
  "prompt_text": "Do you enjoy living in your hometown?",
  "audio_url": "https://s3.wispace.app/audio/sample.mp3",
  "test_type": "Practice",
  "test_code": "FULL-TEST-001",
  "transcript": null
}
```

The AIHUB public boundary accepts only HTTPS URLs on the exact
`s3.wispace.app` host (the S3-compatible SeaweedFS origin), with the default HTTPS port, no embedded credentials
or fragment, a maximum length of 2,048 characters, and optional query
parameters for signed URLs. AIHUB validates the URL but does not download it.
The AI Speaking service owns retrieval, does not follow redirects, enforces the
25 MiB downloaded-audio ceiling, and must complete retrieval and grading within
the shared 60-second operation deadline. These are provider-side guarantees, not
behaviors the gateway can enforce while it avoids fetching the URL. The
authenticated Production JSON smoke on 2026-09-15 used a real WAV object on
`s3.wispace.app` and returned the normalized grading response through AIHUB;
that proves the end-to-end retrieval path while leaving the provider-owned
guardrails governed by this contract. An arbitrary URL is not an acceptable
public contract.

## 5. Success response contract

The AI Speaking service success body is a JSON object with `status: "success"` and a
`data` object. The following groups are the contract consumed by AIHUB:

The provider's live OpenAPI document, checked on 2026-10-07, also declares the
root-level `usage` and `metrics` fields. `usage.input_tokens`,
`usage.output_tokens`, and `usage.total_tokens` are required keys but each is
`integer | null`; the provider says `null` means it could not obtain usage from
an LLM call, and `0` means no LLM call was made. `metrics.ai_processing_ms` is a
required integer. The published example contains non-null token values and a
processing time. AIHUB records only non-negative integer token counts and the
non-negative processing time; it never turns `null` into zero. All three token
counts must be valid for `metering_status = 'complete'`. The provider also
publishes `usage.cost`, which AIHUB ignores and which is outside issue #57's
contract.

The updated OpenAPI snapshot records the published schema and example. The
telemetry-only production capture confirms non-null runtime values for these
fields; the AIHUB production usage record is still needed to verify persistence
and close issue #57.

| Group                  | Required fields                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scorability`          | `is_scorable`, `confidence`, `display_band`, `message_vi`                                                                                                             |
| `estimated_band`       | `overall`, `fluency_coherence`, `lexical_resource`, `grammatical_range_accuracy`, `pronunciation`; each is 0–9 in 0.5 steps.                                          |
| `transcript`           | `text`, non-negative `word_count`, non-negative `duration_seconds`                                                                                                    |
| `relevance`            | `on_topic`, `score` from 0–1, `feedback_vi`                                                                                                                           |
| `fluency_metrics`      | `speech_rate_wpm`, `pause_count`, and `mean_length_run_words`; each may be `null` when the service cannot derive the metric. AIHUB must not replace `null` with zero. |
| `pronunciation_detail` | `summary` counts plus per-word `word`, scores/classes, `syllables`, and `phonemes`                                                                                    |
| `language_analysis`    | `grammar_errors` and `vocabulary_upgrades` with the documented text fields                                                                                            |
| `feedback`             | `summary_vi`, `strong_point_vi`, `action_plan_vi`                                                                                                                     |

`question_id` is required in `data`; `test_type` may be a string or `null`.
AI Speaking service-only identifiers such as `session_id`, `test_id`, and `user_id` may be
present for internal tracing but are not part of the AIHUB public response.

The provider may include `performance_timing` for internal telemetry, including
`llm_seconds` and component timings. AIHUB must drop that entire group before
returning the normalized response. The provider's `words`, `syllables`,
`phonemes`, `grammar_errors`, and `vocabulary_upgrades` values are always arrays;
`fluency_metrics` may be `null` and AIHUB preserves that value.

The machine-enforced boundary is
`src/contracts/speaking/grading.ts`. A 2xx body that does not satisfy that
contract is a contract violation; AIHUB does not guess missing fields or pass
through the raw AI Speaking service envelope.

## 6. AIHUB normalized response

AIHUB returns the shared `{ data, meta }` envelope. `data` contains only the
approved scoring groups above plus `question_id` and optional `test_type`; it
never contains `performance_timing`.
AI Speaking service envelopes, credentials, assertions, audio, private IDs, and
raw service details never cross the public boundary.

## 7. Error contract

The AI Speaking service should keep these statuses stable and use a machine-readable
body such as `{ "detail": "..." }` for diagnostics:

| Status | Meaning                                                 |
| ------ | ------------------------------------------------------- |
| `400`  | Invalid or missing metadata/audio.                      |
| `401`  | Missing or invalid AI Speaking service credentials.     |
| `413`  | Audio or request exceeds the AI Speaking service limit. |
| `422`  | Input parameter type or schema validation failure.      |
| `429`  | AI Speaking service throttling.                         |
| `5xx`  | AI Speaking service or pipeline failure.                |

AIHUB maps statuses to shared error categories and never exposes `detail` or
raw response bodies to the client. AI Speaking service logs and errors must not contain
secret headers or raw audio.

## 8. Compatibility and change control

- Additive optional response fields are non-breaking only when they are outside
  the normalized contract and do not change the meaning of existing fields.
- Renaming/removing fields, changing types/ranges/nullability, changing enum
  values, or changing error semantics requires a versioned review and a new
  approved fixture before deployment.
- The AI Speaking service owner, WISPACE, and AIHUB must approve the fixture and update this file,
  the machine schema, and the integration tests together.
- Proposed, pending approval by the AI Speaking service owner and WISPACE
  ([ADR-0131](../../adr/0131-customers-are-told-when-grading-behavior-changes.md)):
  the service owner tells AIHUB before any change to the model, prompt, or
  rubric and evaluation that can move the bands returned for the same input,
  even when the response shape does not change. The notice gives the effective
  date and the band evidence on a fixed reference set. AIHUB needs at least 14
  days when the change is expected to move bands past the agreed tolerance. The
  duty does not bind until it is approved.

## 9. Drift check

AI Speaking publishes its own OpenAPI document. A snapshot of it is committed
at `test/fixtures/ai-speaking/provider-openapi.snapshot.json`, and
`test/provider-contract-drift.spec.ts` compares each transport's HTTP-200
envelope, data and consumed usage and timing fields with what AIHUB checks.
`test/speaking-request-contract.spec.ts` sends both adapters' minimal and
populated requests through the HTTP serializer and checks the resulting
multipart and JSON values against their respective provider request schemas.
Multipart scalar values are decoded according to their published types. The
request check asks whether AIHUB's values are accepted, so a more permissive
provider schema is compatible. The response check reports places where a response that
obeys the provider's contract would be refused here, and each is a customer's
`502 AI_SERVICE_CONTRACT_VIOLATION`:

- the provider allows `null` and AIHUB does not (`nullable`);
- the provider may omit a field that AIHUB requires (`optional`);
- the two disagree on a type or an enum value, or the provider has a key that a
  closed AIHUB object rejects (`type`, `enum`, `extra-key`).

AIHUB being looser than the provider, and AIHUB tightening a numeric bound the
provider does not publish, are not reported. Differences already known are
listed, each with its reason, in `provider-drift.allowed.json`; a new one fails
the spec, and so does an entry that no longer applies.

Once a week a workflow re-fetches the live document and fails when it differs
from the snapshot. Then run `bun run provider:refresh`, read the diff, and run the
drift spec: either change the schema, which section 8 says needs a versioned
review and an approved fixture, or record the difference with its reason. AI
Writing is not covered, because its document declares no response schema for
its grading endpoints.

## 10. Proposed work-deadline extension

The proposed internal `x-request-deadline` behavior is defined in the
[AIHUB to AI Service work-deadline contract](../aihub/ai-service-work-deadline-v1.md).
It carries the remaining dispatch-work milliseconds for each call. This
extension is pending written approval from the AI Speaking service owner, AIHUB,
and WISPACE. No provider-side deadline honoring or model-compute cancellation is
asserted until the service has its own implementation and tests.

## 11. Provider v1 support period

On 2026-11-02, the AI Speaking provider stated that `/api/v1/speaking/*` has no
fixed removal date. It will remain available while WISPACE uses it; when
WISPACE stops using it, the provider will notify AIHUB and then turn it off.
The provider gave no fixed notice interval. The AIHUB `/v2` routes do not depend
on provider `/v1`. [Source: provider answer on #1450](https://github.com/AiHub-Ecosystem/aihub-be/issues/1450#issuecomment-6581680100).

That support has ended. The provider removed `POST /api/v1/speaking/grading` and
`POST /api/v1/speaking/grading-json` from Production on 2027-01-02 at 03:28 UTC,
and will not restore them, because v1 depended on a scoring licence that is no
longer active. It gave no separate notice of the date.
[Source: provider answer on #2783](https://github.com/AiHub-Ecosystem/aihub-be/issues/2783#issuecomment-8303999748).
AIHUB retired its two `/v1` Speaking grading routes for the same instant
([ADR-0292](../../adr/0292-retire-v1-speaking-grading-early.md)).
