# ADR-0251: The Organization API-key inventory is paginated; the fifty-key limit is a Bearer-path security control

- Status: Proposed — decisions confirmed by the AIHUB owner on 2026-12-09 in [#2246](https://github.com/AiHub-Ecosystem/aihub-be/issues/2246); implementation proceeds on a worktree branch at the owner's direction; production evidence pending and gates acceptance (see Confirmation).
- Date: 2026-12-09
- Amends: [ADR-0032](0032-organization-api-key-list-boundary.md)
- Related: [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md), [ADR-0130](0130-collection-routes-are-paginated-by-limit-and-cursor.md), [ADR-0134](0134-bounding-an-existing-collection-is-a-breaking-change-accepted-once-under-v1.md), [ADR-0188](0188-pending-invitation-authority-and-management-serialization.md), [#937](https://github.com/AiHub-Ecosystem/aihub-be/issues/937), [#2183](https://github.com/AiHub-Ecosystem/aihub-be/issues/2183), [#2246](https://github.com/AiHub-Ecosystem/aihub-be/issues/2246)

## Context

`GET /v1/organizations/{organization_id}/api-keys` returned every active key of an
Organization with no pagination. ADR-0032 made the absence of pagination a
consequence of the fifty-key active limit, and ADR-0134 kept the route unbounded
only under that enforced limit. Two facts broke the premise:

- The operator CLI deliberately bypasses the cap. Its repository records
  "Entitlements and the active-key cap are the Bearer path's, not this one's"
  and inserts without a count check; new rows default to active. [#2183](https://github.com/AiHub-Ecosystem/aihub-be/issues/2183)
  requires preserving that bypass, so the exemption is intentional, not a bug
  to silence.
- The fifty-key limit was never only a response bound. Its code rationale is
  security: one compromised owner or admin session cannot mint live
  credentials without limit. That rationale binds the Bearer self-serve path;
  an authorized operator needs no such bound.

The count also ranged over the wrong set: every stored-active row, internal
keys included, and the inventory listed internal keys to owners and admins.
[#937](https://github.com/AiHub-Ecosystem/aihub-be/issues/937) owns the internal-key
rotation defect; this record settles the counting and listing scope it
depends on.

## Decision

- **Paginate the inventory.** The route follows ADR-0130: optional `limit`
  (default 100, maximum 500, out-of-range refused with `400 INVALID_REQUEST`)
  and `cursor`, `data.next_cursor` required and `null` on the terminal page,
  keyset ordering newest-first by creation time with the identifier as
  tie-break (the published order, unchanged), cursor scoped to the
  Organization. Bounding a collection returned whole is breaking in meaning
  under ADR-0134, so this is the new compatibility decision ADR-0134 requires;
  it rides on the ADR-0134 evidence recorded under Confirmation, which gates
  acceptance of this record and the merge/release of the implementation. For an Organization at or below the default page the
  array content is unchanged and `next_cursor` is `null`.
- **Re-scope the limit to customer API keys.** The fifty-key limit counts
  active, non-internal keys of any origin — Bearer-issued or operator-issued —
  inside the Bearer creation transaction, and is refused at fifty. Its purpose
  is the compromised-session bound, not the response size; pagination carries
  the response-size guarantee now.
- **Internal keys leave the customer surface.** An internal key does not appear
  in the inventory and does not count toward the limit. [#937](https://github.com/AiHub-Ecosystem/aihub-be/issues/937)
  keeps the remaining mechanics: rotation copies `internal` to the
  replacement, and the rule for customer rotation/revocation of an internal
  key.
- **Operator issuance keeps its bypass.** No count check is added to the
  operator path, and no warning is added to the CLI: each issuance is already
  attributed and audited under ADR-0188 and [#2183](https://github.com/AiHub-Ecosystem/aihub-be/issues/2183).
  The operator remains the only supported path past fifty customer keys.
- **Over-bound Organizations are left alone.** An Organization already above
  fifty customer keys keeps every key: none is deleted, revoked, hidden, or
  truncated. Pagination traverses the complete inventory; Bearer creation is
  refused while the count is at or above fifty; operator issuance is
  unchanged.
- **Listing stays active-only.** The inventory answers which credentials are
  live. Listing revoked rows reopens a separate decision and is out of scope
  here.

## Consequences

ADR-0032 is amended where it made pagination a consequence of the cap:
raising the cap no longer reopens pagination, because pagination now exists,
and the cap's remaining justification is the security bound above. ADR-0134's
api-keys case ("may stay unbounded only when an enforced per-Organization
limit bounds its size") no longer describes this route.

The Integration Guide sentence "an Organization holds at most 50 of them" is
replaced at implementation time with the two statements this record makes
true: Bearer issuance stops at fifty customer keys, operator issuance may
exceed it, and the inventory is paginated. The change ships under `/v1` as an
ADR-0134 exception with a Public API Contract minor bump. Rollback follows the
ADR-0134 shape: the previous version returns the whole collection and ignores
`next_cursor` semantics from the client side, while a client that sends
`limit`/`cursor` to the rolled-back server meets its closed query schema and
receives `400 INVALID_REQUEST`; a client that treats a missing `next_cursor`
as the end of the list keeps working against both.

## Confirmation

Decisions confirmed by the AIHUB owner on 2026-12-09 in the #2246 grilling
(cap as security control; paginate and keep the bypass; internal keys out of
inventory and count; `/v1` exception; freeze over-bound Organizations;
active-only; no CLI warning). Production evidence following the ADR-0134
pattern is still to be recorded here:

- Per-Organization active customer-key counts in production, and whether any
  Organization exceeds fifty today (read-only `SELECT` over `api_keys` on
  `status`/`internal`).
- Per-Organization active internal-key counts.
- Known consumers of `GET /v1/organizations/{organization_id}/api-keys`.

Implementation proceeded on a worktree branch at the owner's direction on
2026-12-09, ahead of that evidence. This record therefore stays Proposed:
the evidence gates acceptance of this decision and the merge/release of the
implementation, and the record flips to Accepted only when the evidence
above is attached here.
