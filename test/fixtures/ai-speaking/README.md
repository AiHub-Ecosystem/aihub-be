# AI Speaking fixtures

## v2.4 provider captures

AI Speaking supplied the original response captures from controlled Production
probes on 2026-10-31. AIHUB captured the additional complete-exam fixtures in
controlled Production probes on 2026-11-02 (#1478). There is no staging
environment. The original success flow submitted two Part 1 questions,
aggregated their Part, aggregated a test result, and read back the question,
Part, and test results; it did not represent a complete three-Part IELTS test.

| File                                       | Operation / result                                                       | HTTP |
| ------------------------------------------ | ------------------------------------------------------------------------ | ---: |
| `grading-v2-question-post.200.json`        | `POST /api/v2/speaking/questions/grading`, first question                |  200 |
| `grading-v2-question-post-second.200.json` | Same operation, second question in the Part                              |  200 |
| `grading-v2-question-get.200.json`         | `GET /api/v2/speaking/responses/{response_id}`                           |  200 |
| `grading-v2-part-post.200.json`            | `POST /api/v2/speaking/parts/grading`                                    |  200 |
| `grading-v2-part-get.200.json`             | `GET /api/v2/speaking/parts/{part_result_id}`                            |  200 |
| `grading-v2-test-post.200.json`            | `POST /api/v2/speaking/tests/grading`                                    |  200 |
| `grading-v2-test-get.200.json`             | `GET /api/v2/speaking/tests/{test_id}`                                   |  200 |
| `grading-v2-audio-unreadable.422.json`     | Question grading with unreadable short audio                             |  422 |
| `grading-v2-invalid-header.400.json`       | Invalid Organization ID header                                           |  400 |
| `grading-v2-missing-header.400.json`       | Missing User ID header                                                   |  400 |
| `grading-v2-not-found.404.json`            | Read for an unknown response ID                                          |  404 |
| `grading-v2-other-user.404.json`           | Read a response owned by another User                                    |  404 |
| `grading-v2-cross-org.capture.json`        | Four steps: another Organization reads the same End-User's response      |  404 |
| `grading-v2-wrong-secret.401.json`         | Invalid service secret                                                   |  401 |
| `grading-v2-validation-post.400.json`      | Earlier probe: invalid `part`                                            |  400 |
| `grading-v2-exam-question-p1-a.200.json`   | Exam: Part 1 question 1                                                  |  200 |
| `grading-v2-exam-question-p1-b.200.json`   | Exam: Part 1 question 2                                                  |  200 |
| `grading-v2-exam-part1.200.json`           | Exam: Part 1 aggregation                                                 |  200 |
| `grading-v2-exam-question-p2.200.json`     | Exam: Part 2 question                                                    |  200 |
| `grading-v2-exam-part2.200.json`           | Exam: Part 2 aggregation                                                 |  200 |
| `grading-v2-exam-question-p3-a.200.json`   | Exam: Part 3 question 1                                                  |  200 |
| `grading-v2-exam-question-p3-b.200.json`   | Exam: Part 3 question 2                                                  |  200 |
| `grading-v2-exam-part3.200.json`           | Exam: Part 3 aggregation                                                 |  200 |
| `grading-v2-exam-test-post.200.json`       | Exam: Test aggregation of Parts 1 to 3                                   |  200 |
| `grading-v2-exam-test-get.200.json`        | Exam: Test read-back                                                     |  200 |
| `grading-v2-part-count-mismatch.200.json`  | Part aggregation with a wrong `expected_question_count`                  |  200 |
| `grading-v2-test-mixed-tests.422.json`     | Test aggregation whose questions used another `test_code`: `mixed_tests` |  422 |
| `grading-v2-test-part-not-found.404.json`  | Test aggregation naming an unknown Part: `part_not_found`                |  404 |

The `grading-v2-exam-*` files are one complete three-Part exam captured on
2026-11-02 (#1478): five graded questions, three Part aggregations and the Test
aggregation, with synthetic speech and identity and `test_type` sent as
`Full-test`. A first run used a question `test_code` different from the Test
aggregation's `test_id` and received `422 mixed_tests`; a second run used the
same value and received 200. The provider later confirmed the exact rules in
[#1450](https://github.com/AiHub-Ecosystem/aihub-be/issues/1450#issuecomment-6608652752):
Test aggregation requires each stored question `test_id` to be null or equal to
the request `test_id`, while Part aggregation compares only the distinct
non-null stored values within that Part. The provider also answered 200, with
the stored question count, to a mismatched `expected_question_count`, and
accepted `full_test` as well as `Full-test` on a Part aggregation.

The provider's v2.4 request and tenant contract, including the required
`X-AIHUB-*` headers, is summarized in
[`ai-speaking-grading-v2.4.md`](../../../docs/contracts/ai-services/ai-speaking-grading-v2.4.md).
The captures are evidence of provider behavior, not an approved AIHUB public
`/v2` response baseline. The provider's 2026-10-31 release accepts AIHUB's
`org_...` Organization IDs directly. A `429 rate_limited` response was not
captured.

`grading-v2-cross-org.capture.json` transcribes the four-step
Production capture AI Speaking posted on
[#1456](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8287435987).
The identities are synthetic and the recording was machine-generated, so the
IDs are kept: they show that the steps concern one record. The provider shortened the `200` bodies, so
only `response_id` is recorded for them, and it did not show the
`X-AIHUB-User-Identity-Mode` value it sent.

Every non-allowlisted string was replaced with `[redacted]`; only the root
`status`, `error.code`, and `data.meta.schema_version`, `result_type`, and
`test_type` values are retained. Keys, types, array lengths, nulls, and numeric
values are preserved. The fixture scrub spec checks these files for unredacted
Vietnamese text and transcript-like values.

## Micro-exercise captures (#2778)

AIHUB captured these on 2027-01-02 in controlled Production probes, one request at a
time. A Node script ran inside the AIHUB Sandbox app container and called AI Speaking
directly with the credentials from the rendered runtime secret bundle. Both
Organizations and the End-User were synthetic, and the spoken answer was
machine-generated. The contract is
[`ai-speaking-micro-exercises-v1.md`](../../../docs/contracts/ai-services/ai-speaking-micro-exercises-v1.md).

| File                                            | Operation / result                                           | HTTP |
| ----------------------------------------------- | ------------------------------------------------------------ | ---: |
| `micro-exercise-<type>.200.json` (8 files)      | `POST /generate`, one file for each `meta.type`              |  200 |
| `micro-exercise-from-result.200.json`           | `POST /from-result`, three exercises from a question result  |  200 |
| `micro-exercise-from-result-reused.200.json`    | The same request again; `reused_count` is 3                  |  200 |
| `micro-exercise-read.200.json`                  | `GET /{exercise_id}` by the owner                            |  200 |
| `micro-exercise-read-cross-org.404.json`        | The same read by another Organization with the same End-User |  404 |
| `micro-exercise-from-result-cross-org.404.json` | Another Organization uses the result as a source             |  404 |
| `micro-exercise-unsupported-code.400.json`      | `POST /generate` with an unknown error code                  |  400 |
| `micro-exercise-invalid-request.400.json`       | `POST /generate` with an unknown field                       |  400 |
| `micro-exercise-wrong-secret.401.json`          | Wrong service secret                                         |  401 |

The exercise text is kept, because a model wrote it from synthetic input. IDs and audio
links are replaced with numbered placeholders, and equal values stay equal. Model,
prompt version and error messages are `[redacted]`, and cost is `0`.
`no_actionable_errors`, `429`, `502` and `504` were not captured.

## v1 captures

`grading.response.json` is the approved v1 success capture. The v1 failure
captures below come from #247. Each file name ends with the HTTP status the
provider returned.

| File                             | Status | Input                                                                  | What the provider returned                                                                                          |
| -------------------------------- | ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `grading-no-speech.200.json`     | 200    | 5 s of 16 kHz mono WAV white noise; 3 s of silence gave the same shape | A normal success body with `scorability.is_scorable: false` and every band at 0, not an error                       |
| `grading-convert-audio.500.json` | 500    | About 9 KB of ASCII text uploaded as `answer.wav`                      | `{"detail": "Grading pipeline failed: [error_convert_audio] ..."}`                                                  |
| `grading-empty-audio.400.json`   | 400    | A 0-byte `answer.wav`                                                  | `{"detail": "Uploaded audio file is empty or corrupted ..."}`. AIHUB refuses audio under 100 bytes before dispatch. |

The v1 provider's captured error bodies are FastAPI's `{"detail": string}`.
They are not the `ErrorResponse` (`{code, message}`) schema that its OpenAPI
document declares. The failure marker appears only inside `detail`.

In the 2026-10-01 and 2026-10-02 incidents, the provider logged
`[error_no_speech]` and AIHUB answered 502. That could not be reproduced on
2026-10-19: silence, white noise, and faint noise all returned the 200
non-scorable body above, so the provider now grades a recording without speech
instead of failing it.

## How the v1 captures were made

On 2026-10-19 a short Node script ran inside the AIHUB Production app container
and posted multipart requests straight to AI Speaking's
`POST /api/v1/speaking/grading`. It used the same base URL, the
`x-client-id`/`x-secret-key` credentials from the rendered runtime secret
bundle, and the same form fields as AIHUB's adapter:

- `user_id=aihub-capture-247`
- `part=1`
- `question_id=p1_hometown`
- `test_type=Practice`

All audio was generated by the script, so no candidate content was used. The
v1 capture scrub spec fails if any `grading*.json` contains Vietnamese text or
an unredacted transcript field.

## Response limits (#377)

AIHUB reads an AI Service response as untrusted input: it bounds the body it
reads and the text it passes on. The Speaking body limit is 1 MiB
(`SPEAKING_RESPONSE_MAX_BYTES` in `src/catalog/operations/operation-catalog.ts`). The
largest capture is `grading-v2-question-post.200.json` at 112,366 bytes, so the
limit is about 9.3 times it. The v1 capture, `grading.response.json`, is 24,288
bytes.

These captures are scrubbed of free text, and the longest string in them is 36
units. The Speaking text limits therefore do not come from these files. They
are the Writing limits (`test/fixtures/ai-writing/README.md`): 4,000 units for
feedback and labels, and 20,000 units for the transcript, which
fits about 3,000 words, over 20 minutes of speech at 150 words a minute.
Raise a Speaking limit only after capturing a real
long response.

Chunking does not change what a body can cost (#2242). The reader copies
each arriving chunk into one buffer that doubles up to the limit and drops
the chunk, so while a body is being read it retains at most one buffer of
the limit — 1 MiB here, under 2 MiB transiently while the buffer grows —
whether the body arrived in one-byte writes or in one write. The regression
(`downstream-http.client.fragmented.spec.ts`) measures this over real
loopback HTTP through the real Undici pool: the same JSON bytes, fragmented
and coalesced, are paused mid-body and the heap after a forced collection is
compared. The previous array-of-chunks reader retained 6,668,319 bytes for
32 KiB of one-byte chunks; the copying reader stays within 512 KiB of the
coalesced sample, including at Writing's 256 KiB limit. The 1 MiB figure
above is the same buffer cap applied at this limit, not a separate
measurement. See the Writing response-limits note for details.
