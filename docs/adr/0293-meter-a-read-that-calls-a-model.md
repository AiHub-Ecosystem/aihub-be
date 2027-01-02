# ADR-0293: Meter a GET that calls a model

- Status: Accepted — approved by the AIHUB owner on 2027-01-02 and implemented for `GET /v2/ielts/writing/progress-insights` (#2739).
- Date: 2027-01-02
- Related: [ADR-0018](0018-monthly-quota-enforcement.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md), [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md), [ADR-0259](0259-speaking-retries-use-the-grading-job-or-look-up-before-reposting.md), [#2739](https://github.com/AiHub-Ecosystem/aihub-be/issues/2739)

## Context

`GET /v2/ielts/writing/progress-insights` reads a learner's graded essays and asks a
model to summarise them. The
[provider contract](../contracts/ai-services/ai-writing-assistant-v1.md) records it. The
provider keeps no copy of the answer, so each call with history costs money again.

AIHUB has no operation like this. Every `GET` in the operation catalog is free, and the
type enforces it: `idempotency: 'none'`, `meteringMode: 'none'`, `maxBodyBytes: 0`. Four
places rely on "a GET is free":

| Place                        | Today                                                           | Risk for a metered GET                                |
| ---------------------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| `dispatch-attempt-policy.ts` | Sends a GET again once after a provider `500` or `502`          | Pays the model twice                                  |
| Fastify                      | Answers `HEAD` from the `GET` handler                           | A `HEAD` probe buys a model call and returns no body  |
| nginx                        | Can resend a GET when a kept-alive connection to the app breaks | One customer request is dispatched twice              |
| OpenAPI and catalog types    | A GET has path parameters and no query schema                   | `task_type` and `limit` cannot be declared or checked |

Admission, quota, concurrency, kill switch and usage recording already follow
`meteringMode`, not the method, so they need no new rule.

## Decision

1. **Method.** The route stays a `GET`. It changes nothing and takes two small query
   parameters, `task_type` and `limit`.
2. **Price.** Every successful call counts as one unit, as a grading call does. This
   includes `NO_DATA`, which the provider answers without a model call. A failed call is
   not billed. Sandbox keeps counting each dispatch (ADR-0056).
3. **Catalog.** A `GET` operation may declare `meteringMode: 'model'`. It must still
   declare `idempotency: 'none'` and no body. A new optional `querySchema` describes the
   query string, and AIHUB refuses an unknown or invalid parameter with
   `400 INVALID_REQUEST` before admission.
4. **No repeat after dispatch.** The automatic repeat after a provider `500` or `502`
   applies only to a `GET` with `meteringMode: 'none'`. This route may repeat once after a
   provider `503` with `Retry-After`, through the existing `retryAfter503Safe` flag,
   because that failure comes before the model call. Connection failures before the
   request is sent keep their current repeat.
5. **`HEAD`.** AIHUB does not serve `HEAD` for a metered `GET`. It answers `404`, as for
   any method a route does not accept, and OpenAPI lists no `HEAD` operation for it.
6. **nginx.** The route gets its own location with a 95-second read timeout and
   `proxy_next_upstream off`.
7. **Caching.** The response carries `Cache-Control: no-store`. AIHUB keeps no copy and
   offers no replay.
8. **Identity and scope.** `X-User-Identity` is required, and AIHUB does not assign one,
   because a new learner has no history. The route uses the new scope
   `writing.progress`. Customer key creation withheld it until both conditions
   under "Required before release" were met (ADR-0128). They were met on
   2027-01-02, so customers can request it.
9. **Timeout.** 85 seconds at AIHUB. The provider stops at 60.

Implementation notes (2027-01-02):

- `parseWritingV3ProviderError` and the dispatcher's status mapping leave
  provider `503` (and AIHUB-side provider `400`) as `AI_SERVICE_ERROR`
  (preserving `Retry-After` on `503` for the single `retryAfter503Safe` repeat),
  matching Writing v3 grading. Provider `503` never becomes `NO_DATA`.
- The first release rejected `writing.progress` in self-service key creation. The
  next one removed that check, after the two conditions below were met. Roll back
  from it only to a release that reads the scope.

## Alternatives

- **Use `POST` with `Idempotency-Key`:** rejected by the owner. It would make a repeat
  free, but it stores a learner's progress report for 24 hours and makes a read look like
  a write.
- **Cache the answer for a short time:** rejected for now. A new graded essay must show at
  once, and the cache would hold learner content that erasure has to find. Reconsider it
  if customers call the route on every page view.
- **Do not bill `NO_DATA`:** possible, and cheap to add later. Left out because one rule
  for every call is easier to explain and to reconcile. Making it free later does not
  break a customer.

## Consequences

- A page refresh, a browser prefetch or a client library that repeats a `GET` is billed
  each time. The Integration Guide must say so and advise customers to call the route from
  their server, keep the result, and turn off automatic repeats.
- A customer whose connection drops cannot fetch the same result again without paying.
- The catalog type no longer proves that a `GET` is free. Code must ask `meteringMode`.

## Required tests

- A provider `500` and `502` cause one dispatch for this route. An unmetered `GET` keeps
  its repeat.
- `HEAD` causes no dispatch and no usage record.
- An invalid query is refused before quota is used.
- A success and a `NO_DATA` each record one billable unit. A provider `503` records none
  and never becomes `NO_DATA`.

## Required before release

Both conditions were met on 2027-01-02:

- The release that teaches readers the scope `writing.progress` is in Production
  on both slots before any customer key receives it (`1b095e791`).
- A non-empty `weaknesses[]` response from the provider is captured before customers
  get keys: `test/fixtures/ai-writing/progress_200_with_weaknesses.capture.json`, with
  eight entries for a synthetic learner.
