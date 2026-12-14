# ADR-0264: A restored email outbox is resolved before dispatch resumes

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q6) for #2439.
- Related issue: [#2439](https://github.com/AiHub-Ecosystem/aihub-be/issues/2439)
- Amends: [ADR-0153](0153-wal-triggered-email-delivery.md) (restore recovery of the outbox)

## Context

`email_delivery_requests` rows can be `queued` in a restored dump although
Resend accepted them after the dump. The poller starts on module init in
every process, and the idempotency key is the row id. Resend keeps those keys
for 24 hours only (ADR-0122), so a later restore can send an accepted email
twice. It can also send a token-bearing email whose token the post-restore
reset (#2437) has just invalidated.

AIHUB calls only `POST /emails`. Resend offers no lookup by idempotency key,
so whether a row was accepted cannot be established from the provider.

Restoring an older dump can also bring back queued ciphertext under a key
version that Vault no longer holds. Today the poller then fails the row with
`key_unavailable` and erases its ciphertext.

## Decision

- **`email:restore-recover --restore-point <ts>`** (dry run by default,
  `--apply` to write) runs in the one-off container from #2436, before any
  poller starts.
- **The 24-hour rule decides resend.** When the restore point is less than 24
  hours old, every send of a row falls inside Resend's retention, so a repeat
  with the same key is suppressed. Beyond that, a row is never sent again.
- **Token-bearing rows** (`verification_email`, `password_reset_email`,
  `organization_invite_email`) are always cancelled with
  `restore_token_invalidated`, even inside 24 hours, because #2437
  invalidates their tokens. The user or an admin restarts the flow.
- **Non-token notification rows** may dispatch normally inside 24 hours and
  are cancelled beyond it.
- **Every cancellation is counted.** Each one is recorded in
  `aihub_email_outbox_restore_cancelled_total{reason,kind}`, and the command
  prints the list. The reasons are `restore_token_invalidated`,
  `restore_idempotency_expired` and `restore_key_unavailable`.
- **A row whose payload key is missing is cancelled with
  `restore_key_unavailable` and keeps its ciphertext.** It is listed in the
  report and can be handled by hand once the key is restored from Vault. The
  poller never reaches it to fail it and erase its payload.
- **Suppression state is not reconciled.** A missing suppression can at most
  send one extra email to a bouncing address, which the delivery-event
  receiver then re-suppresses. A resurrected suppression is removed again by
  an operator. This is accepted, and the Security journal (ADR-0263) does not
  grow to cover it.
- **Terminal-row pruning stays with #267.** Once #267 is implemented, the
  restore procedure runs its prune against the restored database before
  delivery resumes.

## Alternatives considered

- **Ask Resend whether a message was sent.** Rejected: there is no such
  endpoint in the API surface AIHUB uses.
- **Send every restored queued row again.** Rejected: duplicates beyond 24
  hours, and token emails after token invalidation.
- **Cancel every restored queued row.** Rejected: inside 24 hours a repeat is
  safe, and a genuinely unsent email would be lost.
- **Journal suppression decisions like security acts.** Rejected: the
  exposure is one extra email to a known-bouncing address, which is
  self-correcting.

## Consequences

- The email pollers stay stopped until this recovery and the rest of the
  reopen checklist (#2436) are complete.
- A cancellation is visible, not silent: the report lists each row, and the
  metric records it per reason and kind.
- The 24-hour rule is a property of Resend's retention. If the provider's
  retention changes, ADR-0122 and this rule must change with it.
