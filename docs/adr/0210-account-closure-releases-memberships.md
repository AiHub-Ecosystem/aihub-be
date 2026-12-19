# ADR-0210: Account closure releases memberships in its own transaction

- Status: Accepted; implemented by #650. ADR-0272 amends decision 6: restore now also requires durable Email Verification Proof, not only a disabled status.
- Date: 2026-11-30
- Related issues: [#650](https://github.com/AiHub-Ecosystem/aihub-be/issues/650), [#651](https://github.com/AiHub-Ecosystem/aihub-be/issues/651), [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288)
- Amends: [ADR-0209](0209-user-account-closure.md), decisions 3, 6, and 8

## Context

ADR-0209 disabled a closed account's memberships during erasure (#651), after
the closure transaction. Implementing the operator command (#650) showed that
this leaves an owner invariant hole. Identity counts owners as active
`owner` memberships, whatever the account's status. Suppose Alice and Bob own
an Organization and an operator closes Alice. Alice's membership stays active
until erasure, so Bob can then disable his own membership: the count still
sees two owners, and the Organization is left with no owner who can act.

The closure reason names in ADR-0209 also overlapped. When a person emails
support to ask for deletion, the act could be read as either `self_request`
or `operator_erasure_request`. The status audit already records the channel
in `actor_source`.

## Decision

1. **Memberships end with the closure.** In the closure transaction, after
   locking the account row, Identity takes every Organization the account is
   active in `FOR UPDATE`, in id order. That is the same first lock a
   membership mutation takes. Identity then counts the other active owners
   under those locks. It refuses when the account alone owns an Organization,
   suspended or not; otherwise it disables every active membership of the
   account. The existing owner count stays correct without change, because a
   closed account never holds an active membership. Another owner counts
   whatever that account's status, as it does for every membership mutation.
   Erasure (#651) no longer touches memberships.
2. **Auth and Identity share the transaction through the composition root.**
   Auth's closure repository receives Identity's membership release as a
   function that takes Auth's transaction client. The Operator CLI binds it.
   Auth imports nothing from Identity, and the release commits or rolls back
   with the status change. Running the two modules' steps in separate
   transactions was rejected: between them the account is still active and
   could create a Self-serve Organization it would then own alone.
3. **Each released membership is audited.** One `membership.disabled` event
   per Organization, actor the closing operator with
   `actor_source = self_declared_operator`, adds `detail.cause =
'account_closure'` so the Organization's owners can tell why a member
   left. A refused closure writes no event anywhere, because nothing changed.
4. **Reasons say why, not how.** The `user_account_status_audits.reason`
   values are `subject_request` (the person asked, through any channel) and
   `operator_decision` (AIHUB closed the account without such a request). A
   self-closure (#654) always records `subject_request`.
5. **Invitation acceptance holds the account row shared.** Acceptance reads
   the accepting account as `FOR SHARE`. A concurrent closure, which holds the
   row `FOR UPDATE`, either commits first, so acceptance sees no active
   account, or waits for the grant and then releases the membership it
   created. Self-serve Organization creation already locks the row
   `FOR UPDATE`.
6. **Restore reverses only a disable.** `user:restore` acts only on a
   `disabled` account. It refuses `closed` and also `pending_verification`,
   which it previously turned `active` without email verification.
   `user:disable` refuses `closed`.

## Consequences

- `user:close --user --actor --reason --target [--dry-run true]` closes an
  account. A dry run executes the whole transaction and rolls it back, so it
  reports the sessions, memberships, and blocking Organizations a real run
  would meet.
- A closed account's memberships are disabled before erasure starts, and the
  ADR-0209 per-store row for `organization_members` now happens at closure.
- The status audit gains a `reason` column that is set only for
  `user_account.closed`, enforced by the table's check constraint.
