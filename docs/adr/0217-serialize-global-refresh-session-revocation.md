# ADR-0217: Serialize global Refresh Session revocation with token rotation

- Status: Accepted
- Date: 2026-12-02
- Related issue: [#2163](https://github.com/AiHub-Ecosystem/aihub-be/issues/2163)
- Amends: [ADR-0158](0158-operator-user-account-disable-and-session-revocation.md), `session:revoke-all-refresh`

## Context

`session:revoke-all-refresh` revoked Refresh Sessions with one `UPDATE` over
every row whose `revoked_at` was null. Under Read Committed, that statement
reads the rows committed when it starts. A rotation that has inserted a
successor but not yet committed holds the predecessor's row lock. The `UPDATE`
waits on the predecessor and revokes it, but it never sees the successor. The
command then reported success and recorded its audit entry while the successor
could keep refreshing. Emergency containment left refresh authority alive.

## Decision

1. The command takes `LOCK TABLE refresh_tokens IN EXCLUSIVE MODE` after it
   validates the actor and before its `UPDATE`, in the same transaction as the
   audit entry. The lock waits for every open transaction that writes or
   row-locks `refresh_tokens`, and it holds off new ones until the command
   commits. The `UPDATE` therefore reads every successor that was committed
   before it. `SHARE ROW EXCLUSIVE` is not enough: it admits a rotation's
   `FOR UPDATE` and then deadlocks against it.
2. **Lock order.** The actor lookup takes `FOR KEY SHARE` on the actor's
   account, the lock the audit row's actor reference would otherwise take at
   insert. The account is then locked before the table, as every other writer
   locks the account before its tokens. Without it, the operator's own
   rotation holding their account deadlocks with the command. The lookup is
   shared, so disable, restore and close lock their actor the same way.
3. **Bounded wait.** The command sets `lock_timeout` to 2 s for its own
   transaction. A longer wait would hit the 5 s transaction timeout first and
   surface as an expired transaction, not as a lock timeout.
4. **Boundary.** The command covers a Refresh Token Family whose rows committed
   before the command acquired its lock, successors included. A sign-in or
   rotation that commits after the command does not belong to the revoked set,
   including one that waited for the lock. The command is not a login ban. To
   stop future sign-ins, use account disable, password reset, or key rotation.
5. **Availability.** While the command waits for its lock (at most 2 s) or holds it, Refresh
   Session work that touches `refresh_tokens` waits. This includes refresh,
   sign-in, logout, password change and reset, and MFA changes. A request that
   waits longer than the request lock timeout fails closed with
   `503 DATABASE_UNAVAILABLE`. Web Session work does not touch the table and
   does not wait. The length of this window is tracked in
   [#884](https://github.com/AiHub-Ecosystem/aihub-be/issues/884).
6. **Failure.** A lock or statement timeout rolls the transaction back, so the
   command revokes nothing and records nothing. The CLI reports exactly that,
   exits non-zero, and does not retry. The operator reruns the command.
7. `revokedCount` keeps its meaning: the rows this command marked revoked.
   ADR-0158's residual User Access JWT window and Web Session scope are
   unchanged.

## Consequences

- When the command reports success, no Refresh Token Family that existed before
  it acquired its lock can keep refreshing.
- No new schema and no change to other writers of `refresh_tokens`. A future writer of
  `refresh_tokens` is covered without opting in.
- The command briefly makes Refresh Session operations unavailable across all
  accounts. This is acceptable for an emergency command and is not acceptable
  for routine use.
