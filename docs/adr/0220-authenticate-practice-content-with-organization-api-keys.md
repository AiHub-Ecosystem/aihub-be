# ADR-0220: Authenticate Practice Content with Organization API keys

- Status: Accepted — approved by AIHUB owner @lengocanh2005it on 2026-12-03 in [#2249](https://github.com/AiHub-Ecosystem/aihub-be/issues/2249); amended by [ADR-0284](0284-practice-content-lists-return-one-random-item.md) (list routes return one random item; caching guidance updated)
- Date: 2026-12-03
- Amends: [ADR-0168](0168-v2-ielts-practice-content-cursor-pagination.md)
- Related: [ADR-0142](0142-a-released-contract-defect-is-corrected-through-an-accepted-change-entry.md), [ADR-0059](0059-non-dispatch-public-api-routes-have-their-own-registry.md), [ADR-0174](0174-bounded-uncached-api-key-lookups.md), [ADR-0129](0129-public-route-and-response-convention.md), [#2250](https://github.com/AiHub-Ecosystem/aihub-be/issues/2250), [#2253](https://github.com/AiHub-Ecosystem/aihub-be/issues/2253), [#2254](https://github.com/AiHub-Ecosystem/aihub-be/issues/2254)

## Context

ADR-0168 published five anonymous `/v2/ielts/...` routes for **Practice
Content**, the IELTS prompts and tests AIHUB republishes from the **Legacy
Content Backend**. That backend now requires an internal key (#2250).
Wispace asked AIHUB to authenticate its own callers, to stop publishing
Wispace-specific identifiers, and to add Listening and Reading detail routes.

Requiring a credential and dropping published fields both break `/v2`.
ADR-0142 says its accepted-change entry is "not a way to ship a breaking
change on purpose: that needs a new major".

## Decision

**Caller authentication.** Practice Content routes take an Organization API
key: `callerAuth: 'api-key'`, `organizationResolution: 'caller'`. The key's
revocation, suspension, Organization policy, and environment binding apply
as on the grading routes. A Production key works on the Production host and
a Sandbox key on the Sandbox host. A **Sandbox trial API key** may read
Practice Content on Sandbox, so the public demo can list prompts before it
grades one.

**Scope.** Each route declares `requiredScope: 'practice.read'` and accepts
`writing.grade`, `speaking.grade` and `writing.exercise` in its place. Every
existing key reads Practice Content without reissue. Issuing a key that only
reads Practice Content waits for a customer who asks for one.

**Cached key reads.** Practice Content routes read the key through the
identity positive cache. A revoked key can read Practice Content until the
Identity Cache Freshness Deadline passes. In exchange, these reads never
spend the deployment-wide uncached lookup budget (ADR-0174) that grading
shares.

**Not an AI Service operation.** The routes stay outside the Operation
Catalog (ADR-0059). They consume no monthly quota, write no usage record,
and spend no Sandbox dispatch allowance.

**Rate limit.** Authentication runs first, so an anonymous caller gets
`401`. An authenticated request then spends from one budget of 120 requests
per 60 seconds per Organization, shared by every list and detail route. An
over-budget request gets `429 RATE_LIMITED` with `Retry-After`. This
replaces ADR-0168's 30 requests per client address. The API-key guard's
failed-key counter per address and ADR-0174's lookup budget bound a flood
of invalid keys. 120 is a starting value, to revisit once there is traffic.

**Upstream credential.** The caller's API key ends at AIHUB. The upstream
request carries only the internal key from #2250.

**List meaning.** Listening and Reading lists return full tests only
(`unitMode=full`). Every list `id` therefore opens a detail route. A list
item whose upstream `id` differs from its `test_id` fails the response as a
contract violation (`502`). The schema does not change, but the set of items
does.

**Detail content.** The Listening and Reading detail responses captured on
2026-12-03 carry no answer keys, explanations, or transcripts. AIHUB maps
detail fields by allowlist, so a field the upstream adds later is not
published until a decision adds it. Question-group `instruction` and
`content`, and passage `paragraphs[].html`, are published as unsanitized
HTML. Gaps in `content` are written as `{{q_N}}` placeholders. The contract
says the consumer sanitizes before rendering. Reading detail has no
`thumbnail_url`, so that field is optional.

**Caching.** Every Practice Content route keeps `Cache-Control: no-store`.
The integration guide tells callers to cache on their own server.

**Contract path.** `/v2` moves to 2.17.0 through one recorded exception to
ADR-0142, with an entry in `accepted-breaking-changes.json` that names this
record. The exception covers only these routes in this release. ADR-0168
used the same exception to remove two `/v1` routes. A third use amends
ADR-0142 instead of repeating the exception. The adoption evidence follows.

- **Code.** No repository in the AiHub-Ecosystem organization calls the five
  routes. This covers AiHub-Frontend `dev` at
  [`d3b6821`](https://github.com/AiHub-Ecosystem/AiHub-Frontend/tree/d3b68212838065e9faf47e516ec9337fe71f7b48)
  and `main`, AiHub-Landing, AiSpeaking and api-ielts-writing. Feature
  branches were not searched.
- **Production traffic.** Nginx logs cover 2026-11-29 00:21 to 2026-12-03
  03:11 UTC, and application logs cover from 2026-11-30. They hold 55
  requests, excluding operator probes during the #2250 incident. Three
  residential addresses made them, and the rest of their traffic is AIHUB
  development (`/docs`, curl, an editor). One burst came from sixteen cloud
  addresses that look like a link scanner. No request reached Sandbox.
- **Gap.** 2026-11-27 04:53 to 2026-11-29 00:21 UTC was rotated out of the
  logs before this check. The routes also returned `502` for about 90
  minutes on 2026-12-03 with no report from any caller.

## Considered Options

- **A User Access JWT (`bearer`).** It ties Practice Content to signed-in
  Customer Web users. The content pairs with grading, which Organizations
  call with API keys.
- **The Customer Web BFF secret only.** It makes Practice Content an
  AIHUB-internal feature and gives Organizations no access.
- **A mandatory `practice.read` scope.** It forces every Organization to
  reissue keys, and Customer Web to change key creation, before anyone
  could read content.
- **Scopes per skill.** Listening and Reading have no grading scope to
  attach to.
- **A `/v3` major.** It runs both majors in parallel through an ADR-0127
  sunset, just to change five routes that nobody has integrated.
- **Server-side HTML sanitization.** It adds a dependency and an allowlist
  AIHUB would have to own, and it still leaves sanitization to the consumer.

## Consequences

- The API-key guard needs a route path that does not name an Operation
  Catalog entry and opens no metering evidence. Trial keys must be admitted
  to that path on Sandbox (#2253).
- A future answer-key field upstream stays unpublished until a new decision
  adds it.
- Rotating the internal key still has to update both Wispace's
  `AihubContentApiKey` and AIHUB's Vault copy (#2250).
