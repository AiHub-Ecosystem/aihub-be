# ADR-0260: Hard stop caps the bill; the quota gate is best-effort

- Status: Accepted; cap allocation and adjustments amended in this record by #2433
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q11) for #76.
- Related issue: [#76](https://github.com/AiHub-Ecosystem/aihub-be/issues/76)
- Amends: [ADR-0018](0018-monthly-quota-enforcement.md) (outage wording and the meaning of Hard stop) and [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md) (the billing statement caps a Hard stop Organization's billable requests at its quota)
- Builds on: [ADR-0019](0019-quota-reconciliation-from-durable-usage.md),
  [ADR-0116](0116-post-result-grading-completion-timing.md)

## Context

`organizations.monthly_request_quota` with `hard_stop_on_quota` reads as a
commercial limit, but it is enforced like an operational protection. Nobody
had said which it is. The two readings disagree about an Organization that
goes past its quota while the quota cannot be verified.

Today's source shows:

- **The gate refuses every Organization the same way.** The admission script
  refuses with `429 QUOTA_EXCEEDED` when `count >= quota`, for every
  Organization; it never reads `hard_stop_on_quota`. A Redis error during
  admission answers `503 REDIS_UNAVAILABLE` for every Organization
  (ADR-0116).
- **The flag acts in one place only:** when the counter is missing and
  rebuilding it from Postgres fails. A hard-stop Organization then gets
  `503`. Any other Organization is admitted as `quota_unverified`, without a
  bound, for as long as the counter stays unverifiable.
- **A hard-stop Organization can still be served past its quota:**
  - up to `max_concurrent - 1` concurrent requests (ADR-0018);
  - background completions after a `504`;
  - Speaking admission when the reservation count is unreadable;
  - a failed counter increment.
- **Billing ignores the quota.** ADR-0097 bills every successful,
  non-replayed Production request. There is no plan, tier or overage price,
  and invoicing is not built (#612, #506, #1468).
- **Only `org:create` sets the fields.** Operator Organizations default to a
  `null` quota without hard stop; self-serve ones to 100 a month with hard
  stop. No command changes them later, and no audit event records a change.
- **ADR-0018's outage sentences are stale.** Its opening paragraph and its
  #659/#632 amendment still say a hard-stop Organization gets `429` during an
  outage. ADR-0116 made that `503 REDIS_UNAVAILABLE`.

## Decision

- **The quota gate is a best-effort protection for every Organization.**
  `429 QUOTA_EXCEEDED` at the quota stays. A bounded overshoot from
  concurrency and late completions is accepted, as ADR-0018 already says.
- **Hard stop is a promise about the bill.** It is a commercial term with two
  parts:
  - a Hard stop Organization is never billed for more requests in a UTC month
    than its quota;
  - whenever its quota cannot be verified, its admission fails closed with a
    retryable `503 REDIS_UNAVAILABLE`.

  The one admission path that still admits it without verification, an
  unreadable Speaking reservation count, must fail closed too (#263).

- **Organizations without Hard stop are billed for what they were served.**
  When their quota cannot be verified they are admitted and marked
  `quota_unverified`, and that usage is billable.
- **The bill is capped at statement time, not on the request path.**
  - For each Hard stop Organization and UTC month, billable requests are
    `min(billable successes, quota)`. Billable successes include background
    completions and `quota_unverified` usage.
  - The excess is shown on its own line ("served over quota, not billed") for
    audit. AIHUB absorbs it.
  - The cap uses the quota in force when the month is closed. #1125 decides
    what a change during the month means. Closures store no quota, so
    re-reading a closed month applies the current terms, not the ones it was
    closed under; that conflict with this sentence is recorded in the
    amendment below and deferred to #1125.
- **`usage_records` is authoritative.** When quota state and billing state
  disagree, `usage_records` wins. The Redis counter is never a source of truth
  (ADR-0018, ADR-0019).
- **`quota_unverified` usage is billable,** subject to the Hard stop cap. It is
  not held for manual review.
- **Only an operator changes quota and Hard stop.** These are commercial terms
  of the customer agreement, and every change must leave an audit event. No
  command changes them today; a follow-up issue adds one.
- **Metering owns the quota.** The port, counter, seed and reconciliation live
  in `metering/quota`, and Gateway's admission script reads them through
  `metering/public`, in one direction.
- **The unit stays one request.**
  - Quotas by token or cost were considered. Cost visibility belongs to #457.
  - Reusing a result for an identical submission was considered and declined:
    model output varies between runs, and keeping submissions conflicts with
    minimal retention.

Correction to ADR-0018: when the quota cannot be checked during graded
admission, the answer is `503 REDIS_UNAVAILABLE`, not `429 QUOTA_EXCEEDED`.
This covers a Redis error, and a counter that cannot be rebuilt for a Hard
stop Organization. A confirmed completed Writing replay is still served.

## Consequences

- A customer with Hard stop has a verifiable promise: the bill never exceeds
  the quota, whatever the gate let through. A dispute over overshoot is
  answered from the statement's over-quota line.
- The request path is unchanged apart from the one fail-closed fix (#263).
  The cap is a statement-time calculation.
- AIHUB bears the cost of a Hard stop Organization's overshoot. The overshoot
  is bounded by concurrency and late completions, and it is visible.
- An Organization without Hard stop can be billed past its quota during an
  unverifiable window. #1971 makes that window visible to operators.

## Amendment (2026-12-16, #2433): applying the cap

**Allocation.** The cap is applied per Organization and month across its
operations in operation-key order: each line takes what the earlier lines left
of the quota, so which line absorbs the cap is deterministic and reproducible.
On a capped line `billable_requests` is the capped count while
`background_completion_requests` and `quota_unverified` stay as served, so
billable no longer equals responses plus background completions there. The
separate over-quota line carries the pre-cap served totals.

**Adjustments come after the cap.** Two consequences follow, and both are
open with #1125:

- A positive adjustment can take a Hard stop total above the quota. An
  operator wrote it, so it is an explicit act outside this record's automatic
  cap.
- A credit for a request that was already in the not-billed excess still
  lowers the capped total, which refunds something never charged.

**The closed-month quota.** The sentence above says the cap uses the quota in
force when the month is closed, but `billing_month_closures` stores no quota,
so re-reading a closed month applies the current terms. A month closed under
one quota can therefore report a difference against another. This is a known
gap, recorded rather than silently overridden, and deferred to #1125.
