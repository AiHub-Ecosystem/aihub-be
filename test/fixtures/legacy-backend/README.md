# Legacy content backend fixtures

AIHUB captured the Writing and Speaking responses from
`https://backend.aihubproduction.com` with anonymous `GET` requests on
2026-11-14. It recaptured Listening and Reading on 2026-12-03 with the internal
key and `unitMode=full` (#2252). There is no staging environment. The
captures back the public schemas in `src/contracts/` and the client specs in
`src/modules/content-proxy/`.

The files hold the legacy backend's own bodies. AIHUB does not serve these
paths: it serves the `/v2/ielts/...` routes of ADR-0168 and ADR-0220 and maps the
upstream body to snake_case schemas. Listening and Reading details were captured
with the internal key on 2026-12-03, using ids from the first `unitMode=full`
list page. The Listening id was `4`; the Reading id was `32`.

| File                              | Upstream request                                              | AIHUB route                             |
| --------------------------------- | ------------------------------------------------------------- | --------------------------------------- |
| `writing-template-task1.200.json` | `GET /api/WritingTemplate`, `X-Task-Type: task 1`             | `GET /v2/ielts/writing/task1/templates` |
| `writing-template-task2.200.json` | `GET /api/WritingTemplate`, `X-Task-Type: task 2`             | `GET /v2/ielts/writing/task2/templates` |
| `speaking-library.200.json`       | `GET /api/Speaking/library?page=<n>&pageSize=<n>`             | `GET /v2/ielts/speaking/library`        |
| `listening-tests.200.json`        | `GET /v1/listening/tests?page=<n>&pageSize=<n>&unitMode=full` | `GET /v2/ielts/listening/tests`         |
| `reading-tests.200.json`          | `GET /v1/reading/tests?page=<n>&pageSize=<n>&unitMode=full`   | `GET /v2/ielts/reading/tests`           |
| `listening-test-detail.200.json`  | `GET /v1/listening/tests/4`                                   | `GET /v2/ielts/listening/tests/{id}`    |
| `reading-test-detail.200.json`    | `GET /v1/reading/tests/32?includePassages=true`               | `GET /v2/ielts/reading/tests/{id}`      |
| `listening-test-detail.404.json`  | `GET /v1/listening/tests/2147483647`                          | `GET /v2/ielts/listening/tests/{id}`    |

The detail error capture returned HTTP 404; the other captures returned HTTP 200.
The legacy backend honours `page` and
`pageSize`, plus `unitMode` on Listening and Reading, and caps `pageSize` at 200 on reading. It returns the whole Writing
list unpaginated, so AIHUB fetches the full Writing list and selects one random
item in memory. For Speaking, Listening and Reading, AIHUB probes
`page=1&pageSize=1` to read the total page count and fetches one random page
with `pageSize=1` when a page other than 1 is chosen. No capture uses
`pageSize=1`, and upstream support for `pageSize=1` is not yet verified.

The repository is public, so each Writing template's author was replaced after
capture: every `userName` value is `Template Author` and every `userId` value is
`1`. The field names and types are unchanged. The public response drops both
fields.

The detail captures contain copyrighted Cambridge IELTS material upstream.
Before saving, passage titles and text, paragraph HTML, sentence text, question
text, group instructions and content, option text, and other prose were replaced
with short `Sample ...` placeholders. Simple HTML tags and every `{{q_N}}` gap
token were retained. Every array was trimmed to at most two elements, preserving
Listening parts with audio and Reading passages with paragraphs. Field names,
types and nesting were preserved, as were structural ids, option labels, enum
values and permanent media URLs. The capture script checked before writing that
no original prose string of 20 or more characters survived; all prose fields,
including shorter ones, were replaced. No internal key was saved.

No capture identifies a user, so per-user counts such as `user_attempt_count`,
`done_count`, and `attemptCount` show the anonymous view. The public response
drops the per-user counts.
