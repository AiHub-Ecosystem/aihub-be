# ADR-0227: Coordinate adaptive dispatch and Fair Share

- Status: Proposed; the downshift transition needs correction before implementation
- Date: 2026-12-04
- Approval: Q1–Q10 accepted in the local issue #2219 design discussion; Q6 reopened after the counterexample below
- Related issue: [#2219](https://github.com/AiHub-Ecosystem/aihub-be/issues/2219)
- Proposed amendments: [ADR-0218](0218-ai-service-dispatch-fair-share.md), [ADR-0173](0173-gateway-prioritized-load-shedding.md)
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

## Settled decisions

The adaptive target remains the sole limit for new dispatch admission and for
the per-Organization ceiling. Existing dispatches finish normally; an
Organization above its new ceiling receives no additional slots until it is
below that ceiling. Another Organization can still use available target
capacity. The hard origin ceiling remains 20.

The governor must distinguish a compliant Organization's work draining after
a downshift from real saturation across Organizations. A separate internal
shedding value was accepted in principle. The current
`aihub_downstream_concurrency_limit` metric continues to report the adaptive
target; no new public metric or Organization label is required.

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

## Downshift transition still to resolve

The initially accepted transition retained the previous shedding limit only
while `inFlight > target`, then collapsed to the target. It fails the original
example: `15 <= 16` collapses the denominator to 16 immediately and recreates
the 93.75% ratio. At target 16, the single-Organization ceiling is 14, so 15
held slots are still draining despite the total being below the target.

The replacement must end protection by reference to the Organization's
current ceiling and must preserve ordinary shedding when Organizations
jointly saturate the origin. It must also define the signal when a competing
Organization arrives or leaves. This transition requires a revised decision;
this proposed record does not supersede accepted runtime policy yet.

The proposed correction derives the shedding denominator from current holders
instead of retaining an earlier limit. With exactly one Organization holding
slots, use `max(target, floor(held / enterShedLevel1) + 1)`; otherwise use the
target. For target 16 and A holding 15 slots, the denominator is 17 and
utilization is about 88.24%. If B takes the remaining slot, the denominator
becomes 16 and utilization is 100%. A holding 14 slots alongside B holding one
still yields 93.75% and ordinary shedding. This is an accounting adjustment,
not an estimate of provider capacity or authorization to admit more work.

This correction needs no historical limit state and also handles a competing
holder leaving. It prevents new escalation caused solely by one Organization
exceeding its lowered share; it does not reset an existing shedding level.
The existing below-75% recovery window still applies. At target 2 with 14
legacy holds, the derived denominator is 16 and utilization is 87.5%, so that
window cannot begin yet. Clipping counted work to the current share would
instead produce 50% and allow early recovery; that is a different policy.

ADR-0218 previously rejected ignoring one Organization's excess because the
ingress hook does not yet know its caller's Organization. The proposed
correction uses the identities of work already dispatched, which Fair Share
already tracks. The ingress hook still need not authenticate the incoming
caller. Acceptance would narrowly reopen that rejected option, while keeping
the original admission and multi-Organization saturation policy.

## Required evidence

- A compliant Organization's held work spans a limit reduction without
  triggering broad shedding solely because of the reduction; a second
  Organization dispatches into the usable slot.
- Real saturation across Organizations still triggers ordinary shedding, and
  neither adaptive admission nor the hard origin ceiling is bypassed.
- Continued healthy demand recovers capacity when service time exceeds the
  queue wait. Live demand, consumed historical demand, aborts, queue-full
  refusals and a fully idle origin have distinct regression cases.
- Queue bounds, reservation ownership, refusal semantics and already-running
  work remain covered by the existing regression lane.

Implementation and final verification follow the corrected downshift
decision. A green unit test alone is not Production evidence.
