# ADR-0278: The Security journal ships from a host job and replays net acts in order

- Status: Accepted
- Revised: 2026-12-27, while #2438 was implemented: decisions 5 and 9
- Date: 2026-12-24
- Approval: The AIHUB owner accepted the design-session recommendations
  (round 1 Q1-Q6 and round 2 Q7-Q14) for #2438.
- Related issue: [#2438](https://github.com/AiHub-Ecosystem/aihub-be/issues/2438)
- Amends: [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md)
  (decisions 2, 3 and 4),
  [ADR-0231](0231-durable-cross-store-erasure-recovery.md)
  (what a Customer End-User erasure must reach before traffic reopens)
- Builds on: [ADR-0035](0035-organization-audit-trail-boundary.md),
  [ADR-0209](0209-user-account-closure.md),
  [ADR-0264](0264-a-restored-email-outbox-is-resolved-before-dispatch-resumes.md),
  [ADR-0276](0276-a-postgres-backup-carries-a-manifest-from-its-own-snapshot.md)

## Context

ADR-0263 decided that a Security journal exists and what it is for. Reading the
code before building it showed where that record does not fit:

- The application holds no R2 credential and no `age` implementation. Both live
  only on the host, with the backup job. An in-app shipper would put a bucket
  credential in every public-facing container.
- Only restrictive acts were journaled. An Organization suspended and then
  restored inside the lost window would be suspended again by the replay.
- `user_mfa_recovery_codes` is keyed by `(user_account_id, code_hash)` and has
  no code id, while the journal may never hold a hash.
- A second-factor change was to disable the account for operator-assisted
  recovery, but no operator command removes a factor. `user:restore` would
  return the account to the factor state the change replaced.
- `user:disable`, a signed-in password change, `identity:release`, removal of a
  Writing embed origin, and Customer End-User erasure (built later, #2259) are
  restrictive and were not listed.
- "Latest state per subject" ignores dependencies between subjects: a closure
  is refused while the account is still a sole owner, and an issuer cannot be
  claimed before its previous holder releases it.
- A transaction can insert before the dump's snapshot and commit after it, so a
  comparison with the Restore point alone misses that act.
- A Customer End-User erasure cannot finish during a restore: its `logs` step
  waits 30 days and its Speaking provider step has no contract yet.

## Decision

1. **A host job ships the journal, every minute.** It reuses the pinned `rclone`
   and `age` of the backup job, the same bucket, credential and recipients, and
   uploads only when unshipped rows exist. Objects live under
   `journal/<database>/`, are named by time plus a random part, and are never
   rewritten. An R2 lock rule and a lifecycle rule on that prefix keep them for
   400 days. Selection is by "not yet shipped", never by a sequence position,
   so out-of-order commits and a restored sequence cannot hide or overwrite a
   row. An alert fires when the oldest unshipped row is older than 5 minutes.
   The restore fence runs one last shipment after the writers stop and before
   the swap when the old database is still readable.
2. **More acts are journaled:** `user:disable`, signed-in password change,
   `identity:release`, Writing embed origin removal, Customer End-User erasure,
   and regeneration of recovery codes, besides the ADR-0263 list.
3. **Withdrawals are journaled as Lift entries:** Organization restore,
   `user:restore`, reopened verification of a disabled account, membership
   reactivation, role promotion, a re-added Writing embed origin and an abandoned
   Customer End-User erasure. A Lift entry cancels the earlier restriction on the
   same subject and never grants access.
4. **An entry names no actor and no secret.** It holds an id, the act, subject
   ids, the database time taken under the subject's lock, and the resulting
   non-secret state. A recovery-code entry holds only the User Account id.
5. **`restore:reapply` replays net acts in recorded order.** It reads decrypted
   entries on stdin, from one hour before `--since`, nets every entry before
   excluding acts whose ids the restored database already holds, drops
   restrictions a later Lift entry cancelled, and applies the rest in order,
   one transaction each. The restored table is used only to exclude entries,
   never as their source. The command
   previews by default and is idempotent. For a Lift entry, netting uses the
   resulting state: owner to member followed by member to admin ends as admin
   and never restores owner. Ownership entries that attach a new owner run
   first so the last-owner check can safely apply the remaining membership
   changes in one pass.
   Each original row is inserted as a shipped marker with `ON CONFLICT DO
NOTHING`; this distinguishes entries held by the restored database using
   INSERT privilege alone, without granting journal reads.
6. **Credential outcomes.**
   - Password reset or change: the restored password hash is replaced by the
     hash of a discarded random value; the user recovers by forgot-password.
   - Second-factor change: the factor and its recovery codes are removed and
     the password is made unusable the same way. The account is not disabled.
   - Recovery-code use or regeneration: every restored code is marked consumed.
7. **Ownership.** The journaled owner is attached as owner when their User
   Account exists and is active, and the previous owner is demoted. Otherwise
   the Organization is left as restored and reported as unresolved. This is the
   one replay that can add a membership: the transfer is its evidence.
8. **What cannot be replayed is never silent.** A subject absent from the
   restored database counts as done. Any other failure is listed as unresolved,
   the remaining entries still run, and the command exits non-zero. The
   `restore-reapply` step is recorded only with nothing unresolved, or waived
   with a reason.
9. **Identity configuration versions move forward.** A replayed configuration
   gets a revision and a JWKS cache version above both the restored and the
   journaled values, plus a margin of 1,000,000. The margin accounts for
   identical saves that advance the cache version without writing a journal
   entry, so a surviving cache entry cannot match it. The row is replaced
   because the update trigger would overwrite the explicit replay revision.
10. **A Customer End-User erasure is re-created, not completed, before traffic
    reopens.** The re-created workflow fences the subject at once and the sweep
    finishes it later. User Account closure and erasure must complete first.
11. **Audit and email.** Each replayed Organization act records a new audit
    event for the operator who ran the command, with the journal entry id and
    the original time. No email is sent; the command lists the accounts and
    Organizations to contact.
12. **Retention and access.** Shipped rows are deleted from Postgres after 30
    days, unshipped rows never. The runtime role may only insert. The private
    key and the decrypted journal stay off the host: the operator decrypts on
    their workstation and streams the entries over SSH.

## Alternatives considered

- **In-app scheduler (ADR-0263).** Rejected: it adds an encryption dependency
  and a bucket credential to public containers to save about 30 s of loss.
- **Add an id to recovery codes.** Rejected: a schema change, and dumps older
  than it would not carry the ids.
- **Disable the account after a second-factor change, plus an operator command
  to remove a factor.** Rejected: it needs a new privileged command and an
  identity-proofing procedure for a rare case.
- **Compare times only.** Rejected: it misses acts in flight at the snapshot.

## Consequences

- A sudden host loss can lose about the last minute of acts, not 30 s.
- After a replayed second-factor change, email possession alone recovers the
  account until the user enrols again.
- Whoever can write the bucket can forge an entry, as they already can a dump.
  The preview therefore shows every ownership and identity-configuration change.
- The journal protects only from its first shipped entry. The command prints
  the earliest and newest entry it read.
- The writer lives in Persistence beside the transaction seam. Persistence
  keeps its flat layout because the writer is one insert with no rules of its
  own (ADR-0232).
- Platform operation suspensions and revoked Writing charts are not journaled;
  the runbook tells the operator to check them by hand.
