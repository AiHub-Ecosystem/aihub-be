# ADR-0216: Redact closed-account ownership transfer audit detail

- Status: Accepted. Implemented by #653. Rollout verified by #653/#656: deployed to Production and Sandbox, with the checked-in verify query returning zero eligible rows in both databases.
- Date: 2026-12-02
- Related issues: [#653](https://github.com/AiHub-Ecosystem/aihub-be/issues/653), [#656](https://github.com/AiHub-Ecosystem/aihub-be/issues/656)
- Amends: [ADR-0035](0035-organization-audit-trail-boundary.md) on audit redaction, [ADR-0209](0209-user-account-closure.md) decision 5, and [ADR-0213](0213-resumable-user-account-erasure.md) decision 2

## Context

`membership.owner_transferred` events store the caller's username as
`detail.previousOwnerUsername` for both applied and denied attempts. The same
event's target label belongs to the member named as the recipient of the
transfer. #651 redacts membership and historical invitation target labels.
Ownership transfer detail can still identify the actor after #651 has released
their username.

## Decision

1. Remove `previousOwnerUsername` from new ownership transfer events. The event
   keeps both parties' durable references, the target label, and the recorded
   roles or denial reason. The audit read already resolves `actor_username`
   from the actor's account, which supplies the placeholder after erasure.
   The response schema keeps `detail` as an object.
2. Permit one additional PostgreSQL trigger operation. For
   `membership.owner_transferred` whose actor is closed, allow exactly
   `OLD.detail - 'previousOwnerUsername'` with all other columns unchanged,
   including `target_label`. Keep the existing label and Organization rename
   redaction rules, as well as the refusal of deletes and all other rewrites.
   Select candidates by `actor_user_account_id` so username reuse cannot cause
   cross-account redaction. Existing target-label redaction still applies when
   the recipient closes their own account.
3. Run transfer-detail redaction as part of shared Account erasure, including
   before the already-erased identity path returns. Until the audit work is
   confirmed, its per-store result must remain incomplete and its retry must
   remain possible by account ID. Retain the #651 ordering that clears
   incoming invitation labels before dropping their lookup rows.
4. Resolve a denied membership mutation's target label in the transaction
   that appends its audit event. Lock and recheck the target account against
   Account closure. If closure wins, append the denial with a null target
   label. If the denial append wins, the subsequent erasure clears its label.
   If another writer already holds the target row, omit the label so the
   target lookup can finish without waiting. ADR-0035 still governs failures
   to append the denial event itself.
5. Drain previous audit writers before historical cleanup. Run a bounded,
   rerunnable backfill for closed actors with the legacy transfer key,
   including accounts already erased under #651. Clear legacy membership
   labels targeting closed accounts in the same backfill. Record aggregate
   results and confirm zero matching rows before calling the rollout
   complete. An image rollback can restore the legacy writer. Reconfirm the
   backfill result after deploying the updated writer again.

These changes preserve the audit row and opaque actor ID while removing the
copied username. Resource labels and details such as Organization names or
API-key names can coincidentally contain the same text. Redaction follows the
field's meaning and its durable relationship to the account.

## Verification

- Prove a new applied and denied transfer omit the copied username. Check
  Customer Web compatibility and confirm the audit read still supplies
  `actor_username`, roles, and the denial reason where applicable.
- In PostgreSQL, cover historical applied and denied events, an unrelated
  active actor with a reused username, and a recipient label that remains.
  Verify the trigger refuses changes to any unrelated field, removal of a
  different detail key, redaction for an active actor, and deletion. Exercise
  the existing label-only and Organization rename exceptions.
- Prove the erasure retry and backfill handle previously erased accounts and
  are safe to repeat. Keep regression coverage for invitation labels, closure
  audit actor, reason and time, and a repeat close producing no second event.
- Exercise both orders of a delayed denied membership audit against closure
  using controlled PostgreSQL concurrency. Verify the deployed revision and
  post-drain backfill evidence in the rollout.
