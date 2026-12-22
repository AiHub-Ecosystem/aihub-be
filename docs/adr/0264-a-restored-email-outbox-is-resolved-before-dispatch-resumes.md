# ADR-0264: A restored email outbox is resolved before dispatch resumes

- Status: Accepted; amended 2026-12-22 for #2439: a missing payload key blocks the recovery, and the resend window is 20 hours
- Date: 2026-12-14
- Amended 2026-12-22 for [#2439](https://github.com/AiHub-Ecosystem/aihub-be/issues/2439),
  before implementation: a missing payload key blocks the recovery, the
  existing cancellation gauge replaces a new counter, the resend window is 20
  hours, and the rows the command may touch are bounded. See
  [Amendment](#amendment-2026-12-22).
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q6) for #2439, and the amendment in a second session on 2026-12-22.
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
so whether a row was accepted cannot be established from the provider, unless
the row already holds a Provider Message ID.

Restoring an older dump can also bring back queued ciphertext under a key
version that Vault no longer holds. Today the poller then fails the row with
`key_unavailable` and erases its ciphertext.

## Decision

`email:restore-recover --restore-point <ISO>` resolves the restored outbox
before any poller starts. It is a dry run unless `--apply true` is given.

- **It requires the held restore fence**, in both modes, and a
  `--restore-point` equal to the one on the marker. On a live system the same
  command would cancel every pending verification and password-reset email. It
  therefore runs through `restore-fence.sh evidence-run`, whose one-off
  services mount the marker.
- **Each queued row takes the first rule that matches:**

  | #   | Condition                                           | Result                                      |
  | --- | --------------------------------------------------- | ------------------------------------------- |
  | 1   | Created at or after the fence time                  | Left alone: a recovery step created it      |
  | 2   | Holds a Provider Message ID                         | Left alone: the provider accepted it        |
  | 3   | Token-bearing kind                                  | Cancelled, `restore_token_invalidated`      |
  | 4   | The Restore point is 20 hours old or older          | Cancelled, `restore_idempotency_expired`    |
  | 5   | Its payload key version is missing from the keyring | Blocks the apply (see below)                |
  | 6   | Any other row                                       | Left `queued` and dispatched after the lift |

- **Token-bearing kinds** are `verification_email`, `password_reset_email` and
  `organization_invite_email`. #2437 invalidates their tokens, so the user or
  an admin restarts the flow.
- **The resend window is 20 hours, not Resend's 24.** Classification happens
  before the lift, and dispatch after it. The four hours cover the rest of the
  reopen checklist. The output prints `safe_until`, the Restore point plus 24
  hours. When the Restore point has passed 20 hours by the time of the lift,
  the command is run again first; it is idempotent.
- **A missing payload key blocks the apply.** Nothing is written, the row stays
  `queued`, and the output names each missing key version. The operator
  restores the key to Vault and reruns, or passes `--discard-missing-key true`
  to cancel those rows with `restore_key_unavailable`, which erases their
  ciphertext like every other cancellation.
- **One transaction applies every cancellation.** Restored leases are ignored,
  because every writer is stopped.
- **Every cancellation is visible.** The output lists each row id with its
  reason, the counts, the actor and the Restore point. The existing
  `aihub_email_delivery_cancelled_timestamp_seconds{kind,reason}` gauge, which
  reads durable rows, gains the three reasons. No database audit row is
  written: `cancel_reason` and `completed_at` are the durable record.
- **The step runs directly after `restore-validate-swap`.** Account erasure
  decrypts related queued rows, so a missing key must surface before
  `closed-account-reerase` fails on it.
- **Suppression state is not reconciled.** A missing suppression can at most
  send one extra email to a bouncing address, which the delivery-event
  receiver then re-suppresses. A resurrected suppression is removed again by
  an operator. This is accepted, and the Security journal (ADR-0263) does not
  grow to cover it.
- **Terminal-row pruning stays with #267**, which also owns running its prune
  against a restored database before delivery resumes.

## Amendment 2026-12-22

A review against the code changed four points of the 2026-12-14 decision:

- **A missing key was to cancel the row and keep its ciphertext.** The table
  forbids that: migration 0027 checks that a payload exists only while the row
  is `queued`. Relaxing the check would also hide the retained address from
  account erasure, which scans `queued` rows only. The key matters only for a
  notification that can still be sent, so blocking loses nothing.
- **A counter, `aihub_email_outbox_restore_cancelled_total{reason,kind}`, was
  to record cancellations.** The command runs in a one-off container that
  Prometheus never scrapes, so the counter would vanish when it exits.
- **The window was 24 hours at classification time.** A row classified in hour
  23 could be sent in hour 25.
- **Token-bearing rows were "always" cancelled.** Rules 1 and 2 now come first:
  an operator recovery can issue a fresh verification email while the fence
  holds, and cancelling an accepted row would falsify its outcome.

## Alternatives considered

- **Ask Resend whether a message was sent.** Rejected: there is no such
  endpoint in the API surface AIHUB uses.
- **Send every restored queued row again.** Rejected: duplicates beyond 24
  hours, and token emails after token invalidation.
- **Cancel every restored queued row.** Rejected: inside the window a repeat is
  safe, and a genuinely unsent email would be lost.
- **Relax the payload check so a cancelled row keeps its ciphertext.**
  Rejected: it needs a migration and changes to erasure and pruning, and no
  command returns a cancelled row to the queue.
- **Journal suppression decisions like security acts.** Rejected: the
  exposure is one extra email to a known-bouncing address, which is
  self-correcting.

## Consequences

- The email pollers stay stopped until this recovery and the rest of the
  reopen checklist (#2436) are complete.
- Prometheus shows the latest cancellation per kind and reason, not how many
  there were. The count is in the command output.
- A provider outage that outlasts the four-hour margin can still duplicate an
  `api_key_near_expiry_notification`, the only non-token kind whose queued rows
  outlive 24 hours. ADR-0122 already accepts that limit.
- A cancelled near-expiry notice is not created again, because its sweep
  records each notice once.
- The window is a property of Resend's retention. If the provider's retention
  changes, ADR-0122 and this rule must change with it.
