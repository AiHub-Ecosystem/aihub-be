# ADR-0259: Speaking retries use the grading job or look up before reposting

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q10) for #304.
- Related issue: [#304](https://github.com/AiHub-Ecosystem/aihub-be/issues/304)
- Amends: [ADR-0014](0014-ai-speaking-d2-contract-boundary.md) — records why
  the synchronous Speaking routes keep no idempotent replay, and what a caller
  does instead
- Builds on: [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md),
  [ADR-0250](0250-route-successors-before-major-retirement.md),
  [ADR-0258](0258-undelivered-responses-stay-billed-and-are-recorded-beside-usage.md)

## Context

Writing grading requires an `Idempotency-Key`. The five synchronous Speaking
grading POSTs declare `idempotency: 'none'`:

- `/v1/ielts/speaking/grading` (multipart);
- `/v1/ielts/speaking/grading-json`;
- `/v2/ielts/speaking/questions/grade` (multipart);
- `/v2/ielts/speaking/parts/grade` (JSON, aggregates stored results by ID);
- `/v2/ielts/speaking/tests/grade` (same).

No ADR said why, or how a caller should retry.

Today's source shows:

- `/v1` is deprecated, with a sunset date of 2027-11-02. `grading-json`
  retires with it and has no successor except the v2 grading-job flow.
- The async grading job (`POST /v2/ielts/speaking/grading-jobs`) already
  accepts an optional `Idempotency-Key` through the shared `IdempotencyService`.
  It fingerprints the JSON body, answers `409` for a reused key with a
  different body, and bills each job once.
- The shared fingerprint cannot see multipart audio: a `Blob` serializes to
  `{}`. Idempotency on a multipart route would first need the audio hashed
  into the input, and no multipart operation has idempotency today.
- Part and Test IDs are chosen by the client. AIHUB already exposes free
  `GET /v2/ielts/speaking/parts/{part_result_id}` and `/tests/{test_id}`.
  These answer only when AIHUB recorded result ownership, which happens when
  the POST completed and was billed.
- A client disconnect aborts AIHUB's AI Service call, so that request is not
  billed. The AI Speaking service has no idempotency key, so whether it
  finished the work is unknown.
- The provider contract (v2.4) says Test reads return the latest result.
  Repeated `part_result_id` behaviour is not stated.

## Decision

- **No new idempotency on the synchronous Speaking routes.** All five keep
  `idempotency: 'none'`. The catalog and generated OpenAPI already say so.
  - **`/v1`:** gets no further investment because it is deprecated.
  - **`questions/grade`:** its retry-safe alternative is the async grading
    job. Making it idempotent would add audio hashing only to duplicate the
    job.
- **Part and Test retry by looking up first.** After the first request has
  ended (client timeout or closed connection), the caller does a free `GET`
  with its own ID:
  - if the result exists, the first request was billed and its result is
    used;
  - after a `404`, the first request was not billed, and the caller reposts
    with the same ID, which is billed once.

  An optional `Idempotency-Key` on these JSON routes stays possible later,
  if the measured count of duplicate runs shows a need.

- **The grading job's key semantics are fixed.** These are the semantics #1973
  implements (completed by the durable row fingerprint in #1973):
  - the fingerprint is the shared service's: the full JSON body, with the
    End-User ID as actor, kept for 24 hours;
  - a reused key with a different body answers `409 IDEMPOTENCY_CONFLICT` and
    never returns the earlier job;
  - the row-level dedupe (`selectKeyedJob`) must not answer differently,
    including when the idempotency record has expired but the job row has
    not.
- **An undelivered synchronous Speaking response stays billed** (ADR-0258),
  and a retry of it is billed again. The window is the bounded Metering write
  plus serialization. **Revisit trigger:** if
  `aihub_billed_undelivered_total` for Speaking operations exceeds 0.1% of
  billed Speaking requests over 30 days, this decision is reopened.
- **AIHUB billing and provider execution are stated separately.** For each
  route, the Integration Guide says:
  - what AIHUB bills on a retry;
  - that AIHUB cannot verify whether the AI Service repeated the work;
  - that repeated `part_result_id` behaviour is unverified.

  It never promises the provider did not run again.

## Consequences

- Every Speaking grading POST has a documented, route-specific retry
  procedure. A caller who needs a retry-safe single-question grade uses the
  async job.
- No code changes are needed for this decision. #1973 aligns the job's
  row-level dedupe with the semantics above.
- A Part or Test repost after a `404` can make the AI Service aggregate twice.
  AIHUB bills it once.
- Synchronous question grading and `/v1` can still be billed twice when a
  caller retries. This is documented, and measured through ADR-0258.
