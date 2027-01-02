# AI Speaking micro-exercise provider contract v1

Status: The provider reports this API live in Production since 2027-01-02. AIHUB
captured it in controlled Production probes on the same day. AIHUB does not
serve it to customers yet; the public shape is decided in
[ADR-0291](../../adr/0291-speaking-micro-exercises-public-contract.md).

Owner: AI Speaking service. Consumer: AIHUB Public API `/v2`.

Sources: the provider's guide "Speaking Micro Exercise API v1" (2027-01-02,
codebook `speaking_v3.1`), its written answers on
[#2778](https://github.com/AiHub-Ecosystem/aihub-be/issues/2778#issuecomment-8300213552),
and the fixtures `test/fixtures/ai-speaking/micro-exercise-*.json`. When the
captures were made, the provider's last reported Production commit was
`e311e25505a2188905b493d063b1bafd9fdbc6c4`.

The API writes short speaking exercises for one learner error, with answers,
Vietnamese explanations and reference audio. It does not accept or grade
attempts. A model writes the exercises and no teacher reviews them.

## 1. Operations

All paths start with `/api/v2/speaking/micro-exercises`.

| Operation              | Purpose                                               | Planned for AIHUB |
| ---------------------- | ----------------------------------------------------- | ----------------- |
| `POST /from-result`    | Exercises from a stored question, Part or Test result | Yes               |
| `GET /{exercise_id}`   | Read one stored exercise                              | Yes               |
| `POST /generate`       | One exercise for an error code sent by the caller     | No                |
| `POST /generate-batch` | 1 to 10 exercises for error codes sent by the caller  | No                |
| `GET` (no more path)   | The learner's exercise history                        | No                |
| `GET /types`           | Exercise types and the error codes each one supports  | No                |

Every operation needs `x-client-id`, `x-secret-key` and the three `X-AIHUB-*`
identity headers, as in section 2 of the
[Speaking v2.4 contract](ai-speaking-grading-v2.4.md).

### `POST /from-result`

| Field             | Type   | Required | Default | Notes                                                   |
| ----------------- | ------ | -------- | ------- | ------------------------------------------------------- |
| `source_type`     | enum   | Yes      |         | `question_result`, `part_result` or `test_result`       |
| `source_id`       | string | Yes      |         | `response_id`, `part_result_id` or `test_id`            |
| `max_exercises`   | int    | No       | `3`     | 1 to 10. The response can hold fewer                    |
| `accent`          | enum   | No       | `en-US` | `en-US` or `en-GB`                                      |
| `reuse_if_exists` | bool   | No       | `true`  | Returns stored exercises for the same learner and input |

The provider chooses the errors (first from `error_priority`), takes the
learner's quotes from the stored result and sets the difficulty from the band.
A code from an older codebook is converted to `speaking_v3.1`; a code with no
single equivalent is skipped.

This operation ignored an unknown request field and answered `200`, while
`POST /generate` refused one with `400 invalid_request`. AIHUB must therefore
refuse unknown fields itself.

### `GET /{exercise_id}`

The optional `accent` query has the default `en-US`. This operation returns only
audio that already exists, so the caller sends the accent used at generation.

## 2. Success responses

The envelope has four keys: `status`, `error`, `usage` and `data`. `usage` is
`null` for `GET`. It holds tokens, cost, model and prompt version for `POST`, and
AIHUB must not return it to customers.

`/from-result` returns `source_type`, `source_id`, `batch_id`, `exercise_ids` and
`items`. `exercise_ids[i]` belongs to `items[i]`. Each item has `meta` and
`exercise`. `data.meta.id` is a readable code that can repeat between learners, so
only the exercise ID identifies an exercise. `usage.reused_count` says how many
items were stored already.

Branch on `meta.type`:

| `meta.type`                  | Questions | Audio | Fields of this type                                                        |
| ---------------------------- | --------: | ----- | -------------------------------------------------------------------------- |
| `shadowing`                  |         3 | Yes   | `meta.stages[]`, `focus_note`                                              |
| `four_three_two`             |         1 | Yes   | `rounds[]`, `auto_record_after_question`                                   |
| `guided_speaking_3_stage`    |         1 | Yes   | `requirement`, `checklist[]`, `stages[]`; audio is inside the stages       |
| `guided_speaking_speak_only` |         1 | No    | `requirement`, `checklist[]`, `min_words`, `max_duration_sec`              |
| `pron_minimal_pairs`         |        10 | Yes   | `options.A`, `options.B`; `correct` is the string `"A"` or `"B"`           |
| `pron_listen_repeat`         |         6 | Yes   | `item_type`, `ipa`, `meta.require_listen_first`                            |
| `pron_read_aloud`            |         6 | Yes   | `item_type`, `ipa`, `meta.unlock_audio_after_attempt`                      |
| `pron_make_sentence`         |         3 | No    | `instruction`, `suggested_words[]`, `min_target_words`, `max_duration_sec` |

- Every `pron_*` type also has `meta.target_sound` and `meta.sound_tips`.
- Except in `pron_minimal_pairs`, `correct` is an object with `sample_answer`.
- `ipa` is `null` when `item_type` is `sentence`.
- Answers and explanations are in the response. In `pron_minimal_pairs`,
  `tts_text` is the answer too. The customer application must hide them until the
  learner has answered.
- The provider can add fields without notice.

## 3. Reference audio

- Audio is on for `en-US` and `en-GB`. AIHUB captured `en-US` only.
- `audio_url` is `null` when synthesis fails or is not finished within about 8
  seconds. The same request with `reuse_if_exists: true` creates the missing
  audio. No captured response contains a `null` link.
- The link does not expire and needs no login. Anyone who has it can listen. A
  request without credentials got `302` with `Cache-Control: no-store`. The
  provider says the target of the redirect lasts 5 minutes.
- A sentence can contain details from the learner's own words. The voice is
  synthetic, never the learner's recording.
- Sentence audio is stored separately for each learner, and its link returns `404`
  after the learner is erased. Single-word audio is shared by all learners.

## 4. Errors

Branch on HTTP status and `error.code`, never on `message`.

| HTTP | `error.code`                                               | Meaning                                             | Captured |
| ---- | ---------------------------------------------------------- | --------------------------------------------------- | -------- |
| 400  | `invalid_request`                                          | Malformed request or identity header                | Yes      |
| 400  | `unsupported_error_code`                                   | The code is not in `speaking_v3.1`                  | Yes      |
| 400  | `no_actionable_errors`                                     | The result has no error to practise; do not retry   | No       |
| 401  | `unauthorized`                                             | Missing or wrong service credentials                | Yes      |
| 404  | `not_found`                                                | Unknown ID, or it belongs to another pair           | Yes      |
| 429  | `rate_limited`                                             | Over the limits in section 5; has `Retry-After: 5`  | No       |
| 502  | `exercise_validation_failed`, `exercise_generation_failed` | The model answer failed checks, or the model failed | No       |
| 504  | `timeout`                                                  | Generation passed 150 seconds                       | No       |

`no_actionable_errors` is unverified. Four synthetic recordings without speech
did not produce it: digital silence failed at grading with
`502 acoustic_scoring_failed`, and white noise, quiet noise and short beeps were
graded with `FC05` (answer too short), so each of them produced an exercise.

## 5. Time, limits and retries

- Generation stops after 150 seconds and returns `504 timeout`. Audio can add about
  8 seconds. The provider asks for a client timeout of at least 180 seconds.
- In the captures one exercise took 2.1 to 6.9 seconds, three from one result took
  4.2 seconds, and a reused answer took 0.1 seconds.
- The provider allows 50 requests per second with a burst of 200, and 300
  concurrent connections, for each `x-client-id`. Grading shares these limits.
- A whole `POST` succeeds or fails. Exercises finished before a failure are stored,
  and a retry with `reuse_if_exists: true` generates only the missing ones.
- An identical request that arrives while the first is running waits for it and
  returns the same exercises with no second model charge. This needs the provider's
  Redis. AIHUB checked a repeat after the first call only, not two parallel calls.
- A provider release that changes the prompt version makes the next call generate new
  exercises.

## 6. Storage, isolation and erasure

Exercises are stored by the pair (Organization ID, End-User ID) until the learner is
erased ([#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781)). They have
no automatic expiry.

AIHUB checked isolation in Production with one End-User ID under two synthetic
Organizations. The second Organization got `404 not_found` when it read the first
one's exercise and when it used the first one's result as a source. The owner could
still read the exercise afterwards.

## 7. Sizes

The largest captured body is 8,518 bytes, for three exercises. The longest text is
under 300 characters. These are small synthetic samples, not limits promised by the
provider.
