# ADR-0234: Keep Undeliverable Recipient protection across Email Outbox key retirement

- Status: Accepted; implemented (#2307)
- Date: 2026-12-05
- Related issue: [#2307](https://github.com/AiHub-Ecosystem/aihub-be/issues/2307)
- Amends: [ADR-0219](0219-undeliverable-recipient-list.md) (missing key versions and re-fingerprinting) and [ADR-0225](0225-undeliverable-recipient-operations.md) (listing closed rows that cannot be decrypted)

## Context

A listing is matched by a fingerprint under one Email Outbox key version. Removing that version makes the listing invisible, and the dispatcher then sends to an address it should refuse. The startup retention gate (#1130) covers only the 24-hour address counters. It runs until it passes once, so it also cannot see a listing that a newer instance writes later under a version this instance lacks. A listing moves to the current key only when a new qualifying event arrives.

## Decision

**The reservation statement refuses to send when a listing cannot be matched.** If any active listing carries a key version the instance's keyring lacks, the statement that spends a dispatch attempt reserves nothing and spends nothing. All email is held, because the affected addresses cannot be told apart. The poller's early held check defers every row before reservation, including a row matching a retained-key listing. If a hold appears between that check and reservation, the reservation still gives a retained-key match precedence over the hold and the poller cancels that row as `recipient_undeliverable`; a direct reservation caller also receives that result. Other rows stay held and queued. A metric and a critical alert report the hold. The instance still boots: listings do not expire, so a boot refusal would turn a permanently lost key into a permanent API outage.

**Re-keying is an Operator command, not a background job.** `email:undeliverable:rekey --target production|sandbox --to-key <version>` refuses a target that is not the current key, moves every active listing to it in bounded batches, preserves listing identity, reason, event count and event times, is safe to repeat and to run beside webhooks, removal and a second run, and skips and counts unreadable rows with a non-zero exit. `--dry-run` reports references per key version, active and closed separately.

**Closed rows are not rewritten.** A key stays in the keyring until no active or closed row references it in the Production and Sandbox databases and 365 days have passed since the last reference ended, which covers PostgreSQL backups.

**A compromised key is removed once its active listings are re-keyed.** Closed rows under it become unreadable, and `email:undeliverable:list` prints `address=<unavailable>` for a closed row it cannot decrypt instead of failing. An active row it cannot decrypt still fails the listing.

**A permanently lost key is recovered by removing the affected listings.** Restoring the key comes first. If that is impossible, an Operator removes each active listing by ID, which needs no decryption, and records why. There is no bulk removal.

**Rollout order.** Distribute the new key; confirm from the start log of current and loaded key IDs that every serving and rollback-capable instance holds it; switch the current ID; re-key; verify no active reference remains. Run re-key and verification again after any rollback.

## Consequences

- A premature key removal stops all email, including verification and password reset, whose credentials can expire while held.
- The held gauge has no series until its first successful read after a restart, so a database failure in that window leaves the alert without data rather than reporting "not held"; once read, a failed read keeps the last value and does not restart the alert's window. With no keyring source wired the gauge is absent rather than 0, so an unwired instance cannot read as "nothing held".
- A listing committed between the pre-capacity check and the reservation statement may spend one row's rate slot, daily budget and recipient allowance on that instance before the reservation holds it (at most about one row per instance each time a hold appears); the capacity ports have no refund, and later passes spend nothing.
- Addresses removed during lost-key recovery can be mailed again until a new bounce or complaint lists them.
- Retired keys accumulate for at least a year.
- The queued-payload and counter problem of a mixed-key fleet stays with #1233.
