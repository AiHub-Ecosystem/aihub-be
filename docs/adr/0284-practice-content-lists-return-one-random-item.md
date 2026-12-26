# ADR-0284: Practice Content list routes return one random item

- Status: Accepted — approved by AIHUB owner @lengocanh2005it on 2026-12-26
- Date: 2026-12-26
- Amends: [ADR-0168](0168-v2-ielts-practice-content-cursor-pagination.md), [ADR-0220](0220-authenticate-practice-content-with-organization-api-keys.md), [ADR-0130](0130-collection-routes-are-paginated-by-limit-and-cursor.md), [ADR-0142](0142-a-released-contract-defect-is-corrected-through-an-accepted-change-entry.md)
- Related: [#2608](https://github.com/AiHub-Ecosystem/aihub-be/issues/2608), [#2003](https://github.com/AiHub-Ecosystem/aihub-be/issues/2003), [#2135](https://github.com/AiHub-Ecosystem/aihub-be/issues/2135), [#2406](https://github.com/AiHub-Ecosystem/aihub-be/issues/2406)

## Context

ADR-0168 published five `/v2/ielts/...` **Practice Content** list routes with
ADR-0130 cursor pagination (`limit` and `cursor`), and ADR-0220 added
Organization API-key authentication and the Listening and Reading detail routes.
Wispace, which owns the upstream content bank, asked AIHUB to return one test
per call instead of exposing the whole bank through paginated traversal.

Changing the five routes to return one random item per call and ignore `limit`
and `cursor` is a deliberate breaking behavior change inside `/v2`. It removes
pagination from these five routes (amending ADR-0130 for these routes only) and
takes one explicit exception to ADR-0142's rule that breaking behavior changes
require a new major.

## Decision

**One random item per call.** The five Practice Content list routes keep their
paths, authentication, scopes, rate limit, `Cache-Control: no-store`, error
mapping, and response schemas, and the two detail routes
(`/v2/ielts/listening/tests/{id}` and `/v2/ielts/reading/tests/{id}`) do not
change:

- `GET /v2/ielts/writing/task1/templates`
- `GET /v2/ielts/writing/task2/templates`
- `GET /v2/ielts/speaking/library`
- `GET /v2/ielts/listening/tests`
- `GET /v2/ielts/reading/tests`

Every call returns exactly one uniformly random item, or an empty array when
the upstream bank is empty. Calls are independent, so repeats are allowed.
`next_cursor` is always `null`. This applies to all callers in both Sandbox and
Production.

**Query parameters accepted and ignored.** `limit` and `cursor` remain declared
optional query parameters validated by the existing
`PracticeContentPaginationQuerySchema`, and their values are ignored. A
malformed `limit` (such as `abc` or `0`), an empty `cursor`, or an undeclared
parameter still returns `400 INVALID_REQUEST`. `limit=500` and any non-empty
`cursor` are now accepted.

**Upstream selection.**

- **Writing Task 1 and Task 2:** Fetch the full list as before, keep validating
  every item in the list, and pick one uniformly random item.
- **Speaking, Listening, and Reading:** Probe `page=1&pageSize=1` (keeping
  `&unitMode=full` for Listening and Reading). Read the total page count
  (`totalPages` for Speaking, `total_pages` for Listening and Reading). A
  missing, non-integer, or negative total fails with non-retryable
  `AI_SERVICE_CONTRACT_VIOLATION`; it must never silently default, because that
  would serve the same item forever. Pick a uniform page in `1..total`. Page 1
  reuses the first response without a second request; any other page issues a
  second request with `pageSize=1`. If the second page returns a valid empty
  list (the bank shrank between calls), return the item from page 1. A malformed
  or failed second response fails as before. Never return more than one item,
  even if upstream ignores `pageSize`. An empty page 1 is treated as an empty
  bank regardless of the reported total, and a reported total of 0 with a
  non-empty page 1 selects from page 1 without a second request.

**Caching.** All Practice Content routes keep `Cache-Control: no-store`. A
caller may keep the selected item on its own server for an active session, but a
list response is not a cacheable copy of the bank.

**Concurrency.** Concurrent identical upstream GETs continue to share one
in-flight upstream call (#2144), while each caller makes its own independent
random pick.

**Contract path.** `/v2` moves from `2.36.0` to `2.37.0` under one explicit
exception to ADR-0142 for this deliberate behavior break inside `/v2`. The
response schemas do not change. OpenAPI removes `maximum: 200` and `default: 20`
from the `limit` query parameter so the published schema matches the accepted
input range (`limit=500` is accepted, with no default) and records a compatible
non-documentation contract change for the minor version bump; `oasdiff` reports
no breaking change, so no `accepted-breaking-changes.json` entry is added.

## Considered Options

- **Ignore `limit` and `cursor` vs reject them.** Ignoring valid `limit` and
  `cursor` lets existing callers that send them keep receiving `200` without
  immediate request failures, while keeping query-schema validation for
  malformed or undeclared parameters. Rejecting them would break every caller
  still passing pagination parameters at request validation time.
- **A `/v3` major.** Running a parallel `/v3` major solely for these five routes
  carries a full ADR-0127 sunset cycle while `/v2` would continue exposing the
  full bank Wispace asked AIHUB to stop serving.
- **Waiting for an upstream `random` parameter.** That leaves full-bank
  traversal open until Wispace implements a new endpoint contract. Shipping the
  probe-then-pick flow meets the request now and leaves a small, localized
  change when upstream adds `random`.
- **`limit=1` with a working cursor.** That shrinks each response to one item
  but still allows a caller to walk the entire bank deterministically via
  `next_cursor`.

## Consequences

- A caller that paginated through `next_cursor` now silently receives a single
  random item and `next_cursor: null`.
- Random selection is a display rule, not extraction protection: callers still
  have 120 requests per 60 seconds per Organization, and Listening and Reading
  detail ids remain sequential integers that can be guessed.
- Speaking, Listening, and Reading can make two sequential upstream calls per
  request, raising worst-case latency from about 10 s to about 20 s.
- Once Wispace offers a `random` upstream parameter, the initial probe request
  can be removed.
- Issues [#2003](https://github.com/AiHub-Ecosystem/aihub-be/issues/2003),
  [#2135](https://github.com/AiHub-Ecosystem/aihub-be/issues/2135), and
  [#2406](https://github.com/AiHub-Ecosystem/aihub-be/issues/2406) were opened
  under the paginated-collection premise and should be revisited against this
  decision. They are left unchanged by this ADR.

## Open Checks Before Release

**Production callers (partially checked on 2026-12-26).** Host logs read by the
coordinator on 2026-12-26 show:

- Nginx access logs from 2026-12-22 00:39 to 2026-12-26 06:33 UTC hold 9
  requests to the list routes and none to the detail routes.
- Four of them were refused with 401. Three succeeded on Sandbox with one API
  key. Two succeeded on 2026-12-23, and their tier is unknown because the
  application logs for that day had already been rotated out.
- No client called the same list route more than once per host, so nothing looks
  like paging or a scheduled sync.
- Gap: logs from 2026-12-03 to 2026-12-21 are gone, and the request metrics do
  not separate these routes, so a weekly or monthly job could be missed. The logs
  must be checked again right before release.

The following checks have **NOT yet been verified**:

- Whether the upstream Legacy Content Backend accepts `pageSize=1` (existing
  captures only show `pageSize=15` and `pageSize=20`).
- How Customer Web Console behaves when each list route returns one item.
