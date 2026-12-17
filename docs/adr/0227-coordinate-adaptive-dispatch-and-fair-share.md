# ADR-0227: Coordinate adaptive dispatch and Fair Share

- Status: Accepted; shared-capacity extension accepted by [ADR-0255](0255-shared-capacity-across-organizations.md) (#398)
- Date: 2026-12-04
- Approval: Q1–Q10 accepted in the local issue #2219 design discussion; reopened Q6 resolved by accepting the downshift denominator
- Related issue: [#2219](https://github.com/AiHub-Ecosystem/aihub-be/issues/2219)
- Amends: [ADR-0218](0218-ai-service-dispatch-fair-share.md), [ADR-0173](0173-gateway-prioritized-load-shedding.md)
- Builds on: [ADR-0185](0185-adaptive-concurrency-limit-for-ai-service-dispatch.md)

## Context

ADR-0218 caps each Organization below the shedding entry of the current
adaptive limit. A downward update changes that ceiling without revoking
already-dispatched work. One Organization can temporarily exceed its new
ceiling even though every acquire obeyed the policy when admitted.

At limit 20, one Organization can hold 17 slots. Two slow completions can
reduce the effective limit to 16 while 15 slots remain held. The governor's
raw ratio becomes `15 / 16 = 93.75%`, above the 90% shedding entry, although
one dispatch slot remains usable by another Organization.

Recovery has a separate ordering problem. At limit 2, one Organization holds
one slot. Its waiters can all expire before that request completes when
service time exceeds the bounded wait. Sampling only the live queue then
loses evidence of eligible demand, and an estimate strictly between 2 and 3
does not grow from a one-request sample.

These are source-level findings, not runtime or Production observations.

## Decision

The adaptive target remains the sole limit for new dispatch admission and for
the per-Organization ceiling. Existing dispatches finish normally; an
Organization above its new ceiling receives no additional slots until it is
below that ceiling. Another Organization can still use available target
capacity. The hard origin ceiling remains 20.

The governor must distinguish a compliant Organization's work draining after
a downshift from real saturation across Organizations. An internal shedding
denominator (`sheddingDenominator`) carries that adjustment to the governor. The
current `aihub_downstream_concurrency_limit` metric continues to report the
adaptive target; no new public metric or Organization label is required.

`DispatchFairShare` owns evidence of eligible demand. Live waiters inform
completion samples as they do today. A waiter that actually entered the
bounded queue and exhausted its permitted wait can leave one coalesced demand
signal for the next completion, even after it has left the queue. An abort
does not leave historical demand; neither does a refusal before queue entry.
The fair-share timer can represent either the two-second wait bound or the
shorter remaining dispatch deadline.

Expired demand informs one completion sample, without retaining a request
body, waiter, or Promise and without accumulating credits per expired waiter.
New eligible demand can rearm the signal. Once no dispatch or waiter remains,
the episode ends and cannot affect a later idle period. Gradient2 receives the
result as a boolean and keeps its existing latency calculation.

Keep the queue wait bound, ten-waiter per-Organization bound, reservation
ownership, refusal codes, retry hints and definitely-not-dispatched semantics
from ADR-0218. This decision remains process-local; cross-origin/shared-host
shedding, mixed-operation latency and recovery-ramp policy remain separate
work in #1983, #1884 and #631 respectively.

## Downshift shedding denominator (Q6)

Reopened Q6 is resolved in favour of deriving the shedding denominator from
current holders and queued competitors rather than retaining an earlier limit.
Retaining the previous limit only while `inFlight > target` failed the original
counterexample: `15 <= 16` collapsed the denominator to 16 immediately and
recreated the 93.75% ratio even though 15 held slots were still draining above
target 16's single-Organization ceiling of 14.

When exactly one Organization holds slots and no competing Organization is
waiting in the fair-share queue, the shedding denominator is
`max(target, floor(held / enterShedLevel1) + 1)`; otherwise it is `target`:

- **Single Organization draining:** For target 16 and A holding 15 slots, the
  denominator is 17 and utilization is about 88.24%, below the 90% shedding
  entry. Additional queued requests from A itself do not count as a competing
  Organization.
- **Competing Organization takes a slot:** If B takes the remaining 16th slot,
  two Organizations hold slots, so the denominator becomes `target` (16) and
  utilization is 100%, triggering ordinary shedding. A holding 14 slots
  alongside B holding one still yields 93.75% and ordinary shedding.
- **Competing Organization arrives and queues:** If target is already at or
  below A's draining holds (for example target 10 with A holding 11) and a
  competing Organization B arrives and enters the fair-share queue because no
  slot is free, `DispatchFairShare` counts B as an active competitor and
  returns `target` as the shedding denominator (`11 / 10 = 110%`), so real
  multi-Organization saturation sheds normally.
- **Competing Organization leaves:** When B departs the queue (timeout or abort
  without taking a slot) or completes and releases its slot, and only A remains
  in held slots and queues, the denominator reverts to
  `max(target, floor(held / enterShedLevel1) + 1)`. This stops new escalation
  caused solely by A draining; it does not reset an existing shedding level. The
  existing below-75% recovery window still applies: at target 2 with 14 legacy
  holds, the derived denominator is 16 and utilization is 87.5%, so that window
  cannot begin yet.

This is an accounting adjustment for the governor, not an estimate of provider
capacity or authorization to admit more work. ADR-0218 previously rejected
ignoring one Organization's excess because the `onRequest` ingress hook runs
before caller authentication. Reopening that option narrowly is sound here
because the per-Organization ceiling is checked when taking a slot, so the
denominator only counts truly held slots and queued competitors that
`DispatchFairShare` already tracks; the ingress hook still need not authenticate
the caller, and a compliant single-Organization load no longer crosses the 90%
threshold while its admitted work drains.

## Required evidence

- A compliant Organization's held work spans a limit reduction without
  triggering broad shedding solely because of the reduction; a second
  Organization dispatches into the usable slot.
- A competing Organization queuing against a draining Organization switches the
  shedding denominator to `target` while queued and restores the single-holder
  denominator upon departure.
- Real saturation across Organizations still triggers ordinary shedding, and
  neither adaptive admission nor the hard origin ceiling is bypassed.
- Continued healthy demand recovers capacity when service time exceeds the
  queue wait. Live demand, consumed historical demand, zero-held timeouts,
  aborts, queue-full refusals and a fully idle origin have distinct regression
  cases.
- Queue bounds, reservation ownership, refusal semantics and already-running
  work remain covered by the existing regression lane.

Verification covers unit and local HTTP dispatch lanes; a green unit test alone
is not Production evidence.
