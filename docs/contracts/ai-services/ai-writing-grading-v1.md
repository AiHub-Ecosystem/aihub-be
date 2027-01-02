# AI Writing grading provider contract v1

Status: Business response shape verified against live captures on 2026-09-07.
Token usage and processing time were observed in direct dev responses for Task
1 on 2026-10-05 and Task 2 on 2026-10-07; production metering verification
remains pending.

Owner: AI Writing service. Consumer: the AIHUB gateway.

Fixtures: `test/fixtures/ai-writing/grade-task1.response.json` and
`test/fixtures/ai-writing/grade-task2.response.json`. Redacted telemetry
captures are in `test/fixtures/ai-writing/grade-task1.telemetry.capture.json`
(2026-10-05) and `test/fixtures/ai-writing/grade-task2.telemetry.capture.json`
(2026-10-07); they contain no essay or raw provider response.

## 1. Scope and endpoint ownership

The current AIHUB gateway exposes the two grading operations below:

| Public AIHUB operation               | Provider operation                | Request |
| ------------------------------------ | --------------------------------- | ------- |
| `POST /v1/ielts/writing/task1/grade` | `POST /v1/grading-feedback-task1` | JSON    |
| `POST /v1/ielts/writing/task2/grade` | `POST /v1/grading-feedback-task2` | JSON    |

Writing question-generation routes are not part of the current gateway scope.
They must not be reintroduced through this grading contract without a separate
approved operation definition.

## 2. Authentication and trust boundaries

- AIHUB authenticates the public caller with its API key and user assertion.
- AIHUB sends the three identity headers on every `/v1` grading call:
  `X-AIHUB-Organization-Id` (the `org_...` Organization ID unchanged, not a
  derived UUID), `X-AIHUB-User-Id`, and `X-AIHUB-User-Identity-Mode`
  (`declared_id` or `signed_assertion`). Identity fields are not placed in the
  request body.
- AI Writing accepts these header-authenticated calls only from a trusted source
  address. A request from any other address, or one without any identity header,
  is rejected with HTTP `403`. A request with an incomplete or invalid set of
  identity headers is rejected with HTTP `400`.
- AIHUB sends no provider bearer token (ADR-0289): the identity headers from a
  trusted AIHUB address are the authentication. Clients never choose the
  identity headers or the provider host.
- Provider credentials, essays, assertions, and raw provider bodies must not be
  logged or returned in errors.

## 3. Request contract

AIHUB validates its public request before dispatch and maps it to the provider
request below. Unknown public fields are invalid.

### Task 1

Public fields:

| Field        | Type   | Required | Limits                                                                                                                                                                                 |
| ------------ | ------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `question`   | string | yes      | 1–2,000 characters                                                                                                                                                                     |
| `chart_type` | enum   | yes      | `Bar Chart`, `Line Graph`, `Pie Chart`, `Table`, `Map`, `Process Diagram`, or `Multiple Graphs`                                                                                        |
| `image_url`  | URI    | yes      | HTTPS URL on any public host; maximum 2,000 characters; no userinfo or non-443 port; the host must be a name, not an IP address; readable without credentials or an expiring signature |
| `essay`      | string | yes      | 1–20,000 characters                                                                                                                                                                    |
| `language`   | `vi`   | no       | Current downstream grading output is Vietnamese.                                                                                                                                       |

Provider mapping:

```json
{
  "question": "<question>",
  "topic": "<chart_type>",
  "essay": "<essay>",
  "url": "<image_url>"
}
```

### Task 1 image retrieval

AIHUB performs a shape check before dispatch: it requires HTTPS, rejects URL
userinfo and non-443 ports, and rejects every IP literal. It accepts
arbitrary DNS hostnames without resolving them; the provider owns destination
validation because it performs the fetch. The provider treats `url` as
untrusted input and sends no customer credentials, cookies, or authentication
headers. It resolves all IPv4 and IPv6 answers and refuses the fetch if
resolution fails or any answer is non-public or special-use. The connection is
pinned to a checked address while TLS verification uses the original hostname.
Redirects are not followed. The response body is limited to 10 MiB and the
total deadline is 10 seconds across DNS, connection, and download. Rejected
fetches use the existing provider error contract and never return a successful
grade or internal network details.

### Task 2

Public fields:

| Field      | Type   | Required | Limits                                           |
| ---------- | ------ | -------- | ------------------------------------------------ |
| `question` | string | yes      | 1–2,000 characters                               |
| `topic`    | string | yes      | 1–200 characters                                 |
| `essay`    | string | yes      | 1–20,000 characters                              |
| `language` | `vi`   | no       | Current downstream grading output is Vietnamese. |

Provider mapping:

```json
{
  "question": "<question>",
  "topic": "<topic>",
  "essay": "<essay>"
}
```

The provider must not require fields that AIHUB does not send. A change to
request names, limits, or chart-type values is a contract change and requires
fixture/test updates.

## 4. Success response contract

Both provider grading operations return the same response shape:

```json
{
  "success": true,
  "data": {
    "task": "IELTS_WRITING_TASK_1_GRADING",
    "overall_band": 7.0,
    "evaluation": {
      "1_task_achievement": {
        "band_score": 7,
        "band_reason": "<reason>",
        "strengths": ["<strength>"],
        "areas_for_improvement": ["<improvement>"]
      },
      "2_coherence_cohesion": {},
      "3_lexical_resource": {},
      "4_grammatical_range_accuracy": {}
    },
    "Overall Assessment": {
      "Summary": "<summary>",
      "Specific Suggestions": ["<suggestion>"],
      "Next Steps": ["<next step>"]
    }
  }
}
```

Both operations also return root-level `usage` and `metrics` siblings. Direct
dev captures on 2026-10-05 (Task 1) and 2026-10-07 (Task 2) observed all three
token fields and `metrics.ai_processing_ms` as non-negative integers. A complete
metering record requires all three token counts together. `usage.cost` was also
observed but is not part of this contract until its meaning and persistence
policy are agreed.

The first evaluation key is `1_task_achievement` for Task 1 and
`1_task_response` for Task 2. The remaining three keys are stable:

- `2_coherence_cohesion`
- `3_lexical_resource`
- `4_grammatical_range_accuracy`

Every evaluation entry must contain a numeric `band_score` from 0 to 9 in
0.5 increments. `band_reason` is a string. `strengths` and
`areas_for_improvement` are arrays of strings; an empty array is the correct
representation when there is nothing to add.

`data_micro` may contain evidence comments used for annotations:

```json
{
  "data_micro": {
    "task_achievement": {
      "inaccurate_data_support": {
        "comments": [
          { "quote": "<essay quote>", "explanation": "<explanation>" }
        ]
      }
    }
  }
}
```

Issue keys are dynamic, but criterion keys must be one of the documented
criteria. `data_micro` is optional; malformed entries are ignored when they do
not contain a usable quote.

## 5. Private fields and redaction

The following must never become part of the public normalized response:

- `data.coT` and any chain-of-thought or internal reasoning;
- `evaluation.*.feedback_detail` when it contains provider-internal detail;
- provider-specific envelopes, raw essay copies, credentials, and assertions;
- unknown private fields that are not explicitly approved for normalization.

The provider should omit chain-of-thought from a production response whenever
possible. AIHUB drops it even when it appears in a captured provider fixture.

## 6. AIHUB normalized response

AIHUB returns the shared `{ data, meta }` envelope with this stable `data`
shape:

```json
{
  "overall_band": 7.0,
  "language": "vi",
  "criteria": [
    {
      "id": "task_achievement",
      "name": "Task Achievement",
      "band": 7,
      "band_reason": "<reason>",
      "strengths": ["<strength>"],
      "improvements": ["<improvement>"]
    }
  ],
  "summary": "<summary>",
  "suggestions": ["<suggestion>"],
  "next_steps": ["<next step>"],
  "annotations": [
    {
      "criterion": "task_achievement",
      "issue": "inaccurate_data_support",
      "quote": "<essay quote>",
      "explanation": "<explanation>"
    }
  ]
}
```

`criteria` contains exactly four entries in criterion order. The machine-
enforced public schema is `src/contracts/writing/grading.ts`; AIHUB treats a
malformed successful provider body as `AI_SERVICE_CONTRACT_VIOLATION` rather
than guessing or returning the raw body.

## 7. Error contract

The provider should return stable HTTP statuses and a machine-readable error
body. AIHUB maps the status to its shared error categories and does not expose
provider detail text:

| Status      | Meaning                                           |
| ----------- | ------------------------------------------------- |
| `400`       | Invalid request or unsupported grading input.     |
| `401`/`403` | Provider authentication or authorization failure. |
| `413`       | Request exceeds the configured body limit.        |
| `422`       | Task 1 image could not be read (see below).       |
| `429`       | Provider throttling.                              |
| `5xx`       | Provider or model pipeline failure.               |

AIHUB maps `422` with `error_code: "image_unreadable"` to `400 INVALID_REQUEST`,
not retryable. Any other `422` stays `502 AI_SERVICE_ERROR`.

## 8. Compatibility and change control

- Additive private fields are safe only when they do not change existing field
  meaning or leak into the normalized response.
- Renaming/removing fields, changing types/ranges/nullability, changing the
  criterion keys, or changing error semantics requires a versioned review and
  a new captured fixture.
- AI Writing, AIHUB, and WISPACE must approve fixture and contract changes
  together. Update this document, the machine schema, adapter tests, and
  `test/fixtures/ai-writing/` in the same change.
- Proposed, pending approval by the AI Writing service owner and WISPACE
  ([ADR-0131](../../adr/0131-customers-are-told-when-grading-behavior-changes.md)):
  the service owner tells AIHUB before any change to the model, prompt, or
  rubric and evaluation that can move the bands returned for the same input,
  even when the response shape does not change. The notice gives the effective
  date and the band evidence on a fixed reference set. AIHUB needs at least 14
  days when the change is expected to move bands past the agreed tolerance. The
  duty does not bind until it is approved.

## 9. Proposed work-deadline extension

The proposed internal `x-request-deadline` behavior is defined in the
[AIHUB to AI Service work-deadline contract](../aihub/ai-service-work-deadline-v1.md).
It carries the remaining dispatch-work milliseconds; required-idempotency
Writing can continue under its hard work deadline after the caller's response
deadline or disconnect. This extension is pending written approval from the AI
Writing service owner, AIHUB, and WISPACE. No provider-side deadline honoring or
model-compute cancellation is asserted until the service has its own
implementation and tests.
