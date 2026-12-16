# Stored-exercise Writing grading design

Issue: [#2414](https://github.com/AiHub-Ecosystem/aihub-be/issues/2414)

Parent: [#2409](https://github.com/AiHub-Ecosystem/aihub-be/issues/2409)

ADR: [0254](../../adr/0254-persist-writing-practice-history-behind-an-embedded-iframe.md)

## Scope

This slice supports grading `short_writing` questions from a retained
practice-session exercise and verifying attempts against immutable grade
records. The standalone micro-exercise grade request keeps its current
contract. Long-writing persistence stays outside this slice.

## Data model

Migration `0106_writing_practice_grades` adds
`writing_practice_grades`.

| Column                                          | Meaning                                                          |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| `grade_id TEXT PRIMARY KEY`                     | AIHUB-assigned opaque grade ID.                                  |
| `exercise_id TEXT NOT NULL`                     | Cascade from `writing_practice_exercises`.                       |
| `environment`, `organization_id`, `end_user_id` | Owner tuple, copied from the exercise and checked on every read. |
| `question_no INTEGER NOT NULL`                  | One question from the retained snapshot.                         |
| `answer_sha256 TEXT NOT NULL`                   | Lowercase hex SHA-256 of the exact UTF-8 answer bytes.           |
| `outcome TEXT NOT NULL`                         | `succeeded` or `failed`.                                         |
| `score INTEGER`                                 | Integer 1 through 10 on success, null on failure.                |
| `feedback TEXT`                                 | Provider comment on success, null on failure.                    |
| `error_code TEXT`, `error_retryable BOOLEAN`    | Safe structured evidence on failure.                             |
| `created_at TIMESTAMPTZ NOT NULL`               | Server commit timestamp.                                         |

A check enforces the success and failure column combinations. The lookup
index is `(environment, organization_id, end_user_id, exercise_id,
question_no, answer_sha256, created_at DESC, grade_id DESC)`. The grade row
has no update path.

`writing_practice_attempts` gains nullable `aggregate_tenths INTEGER` and
`grade_verification JSONB`. The aggregate is stored in tenths so half-up
rounding uses integer arithmetic. The verification evidence records the
selected grade ID for each question and the reason for each unselected
question. Existing attempts remain readable. Their verification evidence is
absent and their existing verified score is unchanged.

## Request contract

`POST /v2/ielts/writing/practice-exercises/{exercise_id}/grades` takes
`{ question_no, user_answer }` with a required `Idempotency-Key`.
`user_answer` is between 1 and 1,500 UTF-16 code units. The exercise ID comes
only from the path. Instruction, question content, hints, sample answer,
rubric and note come only from the retained snapshot.

The exercise must belong to the request's Environment, Organization and
End-User ID. A missing or foreign exercise is `404`. The snapshot must be
`short_writing`, and `question_no` must name a stored question, otherwise the
request is `400 INVALID_REQUEST` with a field path. The 1,500-unit limit from
ADR-0254 decision 11 applies to the stored type.

The response is a grade record with `grade_id`, `exercise_id`, `question_no`,
`score`, `feedback`, `created_at`, `answer_sha256` and `outcome` on success.
A failed provider grade returns the safe structured error through the normal
error envelope while retaining its failed grade record for attempt evidence.

## Provider mapping

For a stored `short_writing` question, AIHUB builds the existing
`writing.v2.micro-exercises.grade` provider request.

| Provider field      | Retained source                      |
| ------------------- | ------------------------------------ |
| `instruction`       | `meta.instruction`                   |
| `question_no`       | Request question number              |
| `question_text`     | Question `question_text`             |
| `question_image`    | Question `question_image`            |
| `hint`              | Question `hint`                      |
| `sample_answer`     | Question `correct.sample_answer`     |
| `ai_grading_rubric` | Question `correct.ai_grading_rubric` |
| `note`              | Question `correct.note`              |
| `user_answer`       | Request user answer                  |

The client cannot supply or override any retained field. The mapped request is
validated by the existing micro-grade contract before dispatch.

## Verification algorithm

Attempt submission runs inside its idempotency completion transaction.
For each question in the exercise snapshot, it computes the exact answer
hash. It selects the newest successful grade with the same owner, exercise,
question number and answer hash whose `created_at` is at or before the
server-side attempt boundary. Ties in `created_at` choose the greatest
`grade_id` in binary string order.

The selected grade IDs are copied into the immutable attempt evidence. A
later grade cannot alter that selection, and a same-key retry replays the
stored attempt.

A `short_writing` attempt has an aggregate only when every question has a
selected grade. Its aggregate is the mean of the scores, stored as
`floor((sum * 20 + count) / (2 * count))` tenths. Otherwise it has no
aggregate. Each unselected question reports `missing_grade` or
`grade_failed` according to its newest matching grade. Reported client scores
stay separate and never establish verified evidence.

The 2.26.0 attempt response shape is kept unchanged: `status` stays the
literal `verified` and `verified_score` keeps the objective `{ correct_count,
total }` form, because widening either is a breaking change to /v2. The
verification result is published additively as optional `grade_verification`
and `aggregate_tenths`; a null aggregate with reasons means unverified.

## Quota and idempotency

The grade route is a graded Writing operation with required idempotency. It
reuses the existing admission order of API-key rate limit, retry budget and
monthly quota, with Writing's existing 20-second operation budget. The
retained exercise ownership, type and question validation happens while
preparing the request. A foreign or unavailable exercise is refused before
dispatch or any new quota spend.

The grade ID is generated once per idempotency key. The completed
idempotency row and the immutable grade row are written in one Postgres
transaction. A same-key replay returns that grade without dispatch or extra
quota. A new key creates a new grade. A provider soft failure (score outside
1 through 10 or an empty comment) is `AI_SERVICE_CONTRACT_VIOLATION` and is
persisted as a failed grade with safe error evidence.

Attempt submission keeps its existing direct idempotent route. It spends no
provider quota, and its attempt row commits with its idempotency completion.
