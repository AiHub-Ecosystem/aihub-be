# ADR-0291: Serve AI Speaking micro-exercises through Public API v2

- Status: Accepted — approved by the AIHUB owner @lengocanh2005it on 2027-01-02; not implemented yet (#2779), and the evidence listed at the end is still required before release.
- Date: 2027-01-02
- Amends: [ADR-0065](0065-aihub-owns-audio-asset-catalog-and-playback-urls.md), for provider-generated reference audio only
- Related: [ADR-0129](0129-public-route-and-response-convention.md), [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md), [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md), [ADR-0146](0146-ai-writing-micro-exercises-public-contract.md), [#2778](https://github.com/AiHub-Ecosystem/aihub-be/issues/2778), [#2779](https://github.com/AiHub-Ecosystem/aihub-be/issues/2779), [#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781)

## Context

AI Speaking can write practice exercises from a grading result that it already
stores. It answered AIHUB's contract questions on #2778, and AIHUB captured all eight
exercise types in Production. The
[provider contract](../contracts/ai-services/ai-speaking-micro-exercises-v1.md) records
both.

Three points need a decision before AIHUB maps anything. The audio links come from the
provider, which ADR-0065 does not allow. A repeated request costs the provider nothing.
One call can take up to 158 seconds.

## Decision

1. **Routes.** `POST /v2/ielts/speaking/micro-exercises` creates exercises from a stored
   result. `GET /v2/ielts/speaking/micro-exercises/{exercise_id}` reads one. They follow
   ADR-0129 and match the Writing route. The other four provider operations stay out
   until a customer needs them.
2. **Request.** The customer sends `source_type`, `source_id`, and optionally
   `max_exercises` (1 to 3, default 3) and `accent`. AIHUB refuses unknown fields and
   always sends `reuse_if_exists: true`. The limit of 3 follows from decision 5: a
   request costs one unit, however many exercises it returns. Raising it later is not a
   breaking change.
3. **Scope and ownership.** Both routes need a new scope, `speaking.exercise`, so a
   grading key does not gain a new billable operation by itself. AIHUB checks that the
   pair owns the source result or the exercise before it calls the provider (ADR-0140
   decision 5). It therefore records the ownership of each returned exercise ID, and
   End-User erasure deletes those records.
4. **Audio.** AIHUB returns the provider's `audio_url` unchanged. This is an exception to
   ADR-0065 for synthetic reference audio only. Learner recordings keep every rule of
   ADR-0065. AIHUB accepts only an `https` link on the provider's own host under
   `/audio/`; any other value becomes `null`.
5. **Metering.** A successful `POST` counts as one unit when at least one exercise is new.
   It is free when every exercise was stored already. A `GET` is free. Usage is recorded
   in both cases, under its own operation name. Sandbox keeps its own rule, which counts
   each dispatch (ADR-0056).
6. **Timeouts.** The operation timeout is 180 seconds and the nginx timeout is 190
   seconds. The shutdown budget does not change, because it already covers the 300-second
   question-grading operation.
7. **Idempotency.** The `POST` keeps `idempotency: 'none'`, like the other Speaking `/v2`
   `POST` routes. The provider returns the same exercises for a repeated request, and
   decision 5 makes the repeat free. AIHUB therefore stores no second copy of text that
   can contain the learner's words.
8. **Errors.** `no_actionable_errors` gets its own public error code, which is not
   retryable, so a customer can tell it from a malformed request. A provider `404` becomes
   `NOT_FOUND` and a `504` becomes `AI_SERVICE_TIMEOUT`. Other failures use the existing
   status mapping. Provider error text is never returned.
9. **Response.** AIHUB owns a public schema separated by `meta.type`. It keeps answers and
   explanations, accepts a `null` audio link, and drops provider `usage`, cost, model and
   prompt version.

## Alternatives

- **Copy the audio to AIHUB storage:** rejected for now. It adds storage, retention and a
  second deletion path for synthetic speech. Reconsider it if customers need links that
  require a login.
- **Leave the audio out:** rejected. `pron_minimal_pairs` asks the learner to hear a word
  and choose A or B, and `/from-result` can choose that type by itself.
- **Count one unit for each exercise:** rejected. The customer cannot know the count before
  the call, because the provider can return fewer.
- **Require `Idempotency-Key`, as Writing does:** rejected. The Writing provider keeps no
  exercises for these routes, so AIHUB has to keep them. AI Speaking does keep them.

## Consequences

- A sentence in the audio can contain details from the learner's own words, and anyone who
  has the link can listen without a login until the learner is erased. The Integration
  Guide must say so, and must tell customers to treat the link as learner data.
- AIHUB cannot revoke one audio link. Only erasure at the provider removes it, so #2781
  must cover exercises and sentence audio.
- If the provider generates exercises and AIHUB's call still fails, the next request can be
  free although the provider paid for a model call. The owner accepts this.
- If the provider's Redis is down, or its prompt version changed, a repeated request can
  generate new exercises and count again.
- Exercise calls share the provider's request limits with grading. Concurrency for
  exercises needs its own limit, so a burst does not slow down grading.
- A new API-key scope is a persisted value. Its rollout follows ADR-0128.

## Required evidence before release

- A capture of `no_actionable_errors`. AIHUB could not produce one with synthetic audio.
- `429`, `502` and `504` are documented by the provider and not captured. They stay
  recorded as unverified.
- The audio condition is met for `en-US`: on 2027-01-02 every captured exercise type that
  has audio returned a link. Check `en-GB` once before the route opens.
