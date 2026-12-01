# ADR-0214: Erase closed-account Avatars at the origin before removing their record

- Status: Accepted. Implemented by #652. Origin rollout check pending.
- Date: 2026-12-01
- Related issues: [#652](https://github.com/AiHub-Ecosystem/aihub-be/issues/652), [#654](https://github.com/AiHub-Ecosystem/aihub-be/issues/654), [#656](https://github.com/AiHub-Ecosystem/aihub-be/issues/656)
- Amends: [ADR-0194](0194-avatar-uploads-are-re-encoded-and-audited.md) decision 3, [ADR-0195](0195-avatar-replacement-and-removal-commit-before-cleanup.md), and [ADR-0209](0209-user-account-closure.md) decision 6 for closed-account Avatar erasure

## Context

Ordinary Avatar removal commits its database change first. If the subsequent
storage cleanup fails, the public object can survive until a sweep deletes it.
Account erasure needs to confirm origin removal and to keep a reference for
retry when it cannot. An Avatar upload authorized before closure can also
reach publication after the account state changes.

## Decision

1. `user:close` after commit and `user:erase` use the same erasure operation.
   Avatar erasure reports a separate `avatar` result and runs even if an
   identity store is incomplete. The CLI exits nonzero while any store is
   `in progress` or `failed`. Self-closure in #654 uses the same Avatar step.
2. Publication acquires the account's Avatar lock and confirms active account
   status before any public write. The active check and publication serialize
   with closure until the storage write and record settle. An authorized
   request that has yet to publish is refused once closure wins. Erasure uses
   the same Avatar lock and must account for an in-flight publication before
   reporting completion. A durable marker precedes the public write. If the
   origin never acknowledges the PUT, erasure stays `in progress` until the
   failed publication is reconciled. A client timeout alone cannot settle it.
3. For closed accounts, delete public objects before removing the current
   Avatar record. Check its exact key and list the account's Avatar prefix to
   cover historical public orphans, including when the record is absent.
   Only valid Avatar keys for that account are eligible. Authenticated HEAD
   verifies absence, including after a successful DELETE. An already absent
   object is safe to retry. Authorization errors, storage errors, and invalid
   pagination yield `failed` and preserve the current record for retry.
4. Bound each pass by time and number of objects. A pass that reaches its
   limit before confirmation reports `in progress`. A retry lists the prefix
   again and works on the remaining objects. Remove the current record only
   after all in-scope public objects are confirmed absent. Report
   `already absent` when the public objects, record, and upload grants are all
   absent.
5. Refuse new upload grants once the account is closed and remove its existing
   grant rows. Previously signed PUTs can still write private staging within
   their validity rules. The existing sweep removes abandoned staging bytes.
   Pending private staging does not block public Avatar erasure completion.
6. Keep existing Avatar audit rows. The durable closure audit records who
   closed the account and why. The erasure report records the Avatar outcome.
   Ordinary Avatar operations keep their authenticated-user audit and their
   commit-before-cleanup order.

## Consequences

The scope is AIHUB's live origin. The public response policy in
[ADR-0069](0069-avatar-is-published-not-signed.md) sets a cache lifetime of up to
one hour from the last successful response. Confirm the public URL behavior
with a synthetic Avatar during rollout. The production storage and cache
configuration has not been rechecked for this decision.
