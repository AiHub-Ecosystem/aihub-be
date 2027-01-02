# ADR-0292: Retire the two `/v1` Speaking grading routes before `/v1`

- Status: Accepted — approved by the AIHUB owner @lengocanh2005it on 2027-01-02.
- Date: 2027-01-02
- Amends: [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md) decision 8, for these two routes only; [ADR-0250](0250-route-successors-before-major-retirement.md) decisions 1 and 5, for one route that retires before its major
- Related: [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md), [#2783](https://github.com/AiHub-Ecosystem/aihub-be/issues/2783)

## Context

AI Speaking removed the operations behind `POST /v1/ielts/speaking/grading` and
`POST /v1/ielts/speaking/grading-json` from Production on 2027-01-02 at 03:28 UTC.
It [will not restore them](https://github.com/AiHub-Ecosystem/aihub-be/issues/2783#issuecomment-8303999748):
they depended on a scoring licence that is no longer active. Since then AIHUB has
answered every valid request with `502 AI_SERVICE_ERROR`, which reads like a passing
fault and names no alternative.

ADR-0138 decision 8 promised `/v1` until 2027-11-02 and lets that date move later, not
earlier. The promise cannot be kept for these two routes.

Nobody is known to use them. AIHUB's access logs show no `POST` to either route from
2026-12-24 to 2027-01-02. The provider's logs, which start on 2026-12-05, show no
successful grading. Earlier use is unknown. The Customer Web's Speaking demo still calls
both routes and has to move to `/v2`.

## Decision

1. **Date.** Both routes are retired as of `2027-01-02T03:28:00Z`, the instant the
   provider removed them. The rest of `/v1`, including the Speaking question catalog and
   the audio upload routes, keeps its sunset of 2027-11-02.
2. **Answer.** Every request gets `410 API_VERSION_RETIRED`, with the `details` that
   ADR-0250 decision 5 defines for a known route, but without `retired_major`, because
   the major is still served. AIHUB answers before it reads the body
   or checks credentials, so a retired call costs no quota and no upload. `Sunset` carries
   the date above.
3. **Successors.** `/v1/ielts/speaking/grading` moves to
   `POST /v2/ielts/speaking/questions/grade`. `/v1/ielts/speaking/grading-json` has no
   direct successor: customers upload the audio and use the grading-job flow. AIHUB does
   not redirect or translate, because the request and response contracts differ.
4. **Catalog.** An operation records its early retirement in `retiredAt`. The guard, the
   `Sunset` header and the OpenAPI document read that one field.
5. **OpenAPI.** `openapi/v1.json` keeps both operations until `/v1` itself retires, marked
   `deprecated` and with the `410` response. ADR-0250 removes a document only with its
   major. Dropping two paths from a supported document would hide the reason from a
   customer who looks for them.

## Alternatives

- **Keep the routes until 2027-11-02:** rejected. They cannot grade, so keeping them only
  keeps a misleading error.
- **Serve `/v1` from the provider's v2:** rejected. Several required `/v1` values have no
  v2 source, and ADR-0138 already refused to invent them.
- **Announce a later date first:** rejected. The routes stopped working before we could
  announce anything, and a notice period would not bring them back.
- **Answer `404`:** rejected. It looks like a wrong path and names no successor.

## Consequences

- This breaks a published promise. The changelog and the Integration Guide say so.
- The old controller, adapters and nginx locations are unreachable and stay for now. A
  follow-up change removes them, so this release can roll back without a contract change.
- Rolling back brings back the `502`, not the grading.
- The capacity benchmark now measures `/v2` question and Part grading. Its earlier
  Speaking baselines and the isolation tolerances do not apply to new runs.
