# ADR-0119: Share a durable daily email budget across provider-account deployments

- Status: Accepted. [ADR-0120](0120-notification-event-catalog.md) puts Notification Event email under the invitation cutoff. [#2150](https://github.com/AiHub-Ecosystem/aihub-be/issues/2150) reserves capacity for password reset.
- Date: 2026-10-22
- Related issue: [#375](https://github.com/AiHub-Ecosystem/aihub-be/issues/375)
- Amends: [ADR-0074](0074-transactional-email-outbox.md) (dispatch reservation accounting)

## Context

Production and Sandbox have separate transactional outboxes but use one Resend
account. A per-database or Redis-only daily counter therefore cannot protect
that account quota across both deployments or survive a Redis reset.

## Decision

Both deployments reserve against one row in the Production PostgreSQL database,
through a separate least-privilege connection configured in their Vault
connection bundles. The atomic row stores the current UTC date, the effective
daily budget, and reservations; its date advances at midnight UTC. Each provider
attempt reserves once before handoff, including attempts that later fail, so
uncertain outcomes consume capacity conservatively. A database error denies the
reservation and leaves the outbox request queued without spending an attempt.

Let `B` be the effective daily budget. Invitations and Organization notices stop
when total reservations reach `I = floor(B × 0.8)`. As amended by
[#2150](https://github.com/AiHub-Ecosystem/aihub-be/issues/2150), the shared
budget is `B − R`, where `R = ceil((B − I) / 2)` is available exclusively to
password reset. Password resets use their reserve first and can then use free
shared capacity. For `B = 80`, the invitation cutoff is 64, the shared budget
is 72, and the reset reserve is 8. At `B = 1`, the single slot goes to password
reset.

The application owns the split. The PostgreSQL upsert applies these admission
thresholds to the effective limits and counters while it holds the shared row
lock, so a concurrent reservation cannot spend the same slot.

Requests denied by the budget stay queued without spending a send attempt. The
poller brings credential-bearing rows back at expiry so the existing
cancellation path erases expired payloads. The dispatch check happens after
registration commits its outbox row, preserving the registration response
defined by [ADR-0178](0178-registration-may-confirm-an-active-account.md).
The existing queue-age admission gate still applies to a prolonged backlog.
[ADR-0153](0153-wal-triggered-email-delivery.md) also reserves the last WAL
pending position for password reset, so verification retries cannot fill all
dispatch positions.

The reserve applies even without the per-Organization bound for attributed
mail proposed in [#1947](https://github.com/AiHub-Ecosystem/aihub-be/issues/1947)
or the signup challenge proposed in
[#1082](https://github.com/AiHub-Ecosystem/aihub-be/issues/1082).

When provider quota changes, operators update `AIHUB_EMAIL_DAILY_SEND_BUDGET`
to the same positive value in both deployments, below the Resend account's
verified daily limit and monthly limit divided across 31 days. Check
the account's Usage API values and record them in the email-outbox runbook before
enabling the release. Prometheus reports total usage and both shares. The
alert rules warn at 80% of the total budget and when the shared budget is full
before 12:00 UTC.

## Consequences

The dedicated connection and one atomic database row coordinate Production,
Sandbox, and replicas without relying on Redis durability. If the shared
database is unavailable, sends pause and the existing queue-age alert reports
the backlog. The counter does not include messages sent outside AIHUB, so
operators must leave quota headroom and recheck provider usage. The daily
reservation cap is not an exact mirror of Resend's live quota; manual changes to
the plan or to the configured cap require an operator review.

The additive migration preserves the global counter for both releases. During
a mixed-version rollout, legacy reservations count against the shared budget
and legacy pollers can still spend the reserve. The first full UTC day after
all Production and Sandbox pollers have upgraded has the reserve guarantee.
Rolling back any poller to a pre-reserve release suspends that guarantee.
