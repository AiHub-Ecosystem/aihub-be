# ADR-0241: Bound email dispatch lease protection and recovery

- Status: Accepted; implemented locally (#1348), release pending.
- Date: 2026-12-06
- Approval: User accepted the recommended answers to Q1–Q7 in the issue #1348 design discussion and confirmed the final shared understanding on 2026-12-07.
- Related issue: [#1348](https://github.com/AiHub-Ecosystem/aihub-be/issues/1348)
- Amends: [ADR-0074](0074-transactional-email-outbox.md) (dispatch lease validity and recovery boundaries only).
- Related: [ADR-0122](0122-provider-wide-email-outage-backoff.md), [ADR-0153](0153-wal-triggered-email-delivery.md), [ADR-0165](0165-production-availability-and-single-host-risk.md).

## Context

An owner comparison protects a request after another worker takes it over, but
does not establish that the current owner's lease is still valid before a
provider call. A reservation on an expired lease can consume the last attempt
and overlap exhausted-request recovery while the provider call is in flight.

Provider acceptance confirms receipt of the send request, not inbox delivery.
An unknown outcome does not prove rejection or non-delivery.

## Decision

Before starting a provider call, dispatch must have valid sending authority
established atomically against the durable row. An expired claim may continue
only after the renewal described below. While that protection remains valid,
recovery must leave the request available for its provider outcome to be
recorded.

Attempt reservation establishes that authority by extending the lease and
spending the attempt in the same atomic mutation. A worker may renew its
expired lease if the row is still queued, still owned by that worker, has an
attempt remaining, and passes the existing recipient eligibility gate. Owner
and state predicates must guard the mutation itself, including after a lock
wait. A replacement claimant that commits first excludes the old worker; a
renewal that commits first excludes a takeover while the renewed lease is
valid. Refusing an otherwise eligible expired owner and waiting for another
claim pass was rejected because atomic renewal can safely continue its work.

Renewal uses the greater of the batch lease duration and 20 seconds. It remains
105 seconds for the default ten-request batch and never shortens a later
existing expiry:

```text
renewal duration = max(batch lease duration, 20 seconds)
new expiry = max(existing expiry, reservation start time + renewal duration)
```

Immediately before provider handoff, dispatch reads fresh time and requires
at least 15 seconds of remaining protection: the existing five-second provider
timeout, five-second request overhead estimate and five-second margin. The
20-second renewal floor leaves five seconds for the reservation round trip.
Without it, a one-request batch's 15-second lease would leave less than the
required handoff budget after any nonzero database delay and repeatedly defer.
The round trip consumes that protection; receiving its reply does not restart
the lease. The overhead remains an estimate, not a bound on database latency
or process suspension.

When a confirmed reservation returns too late for that handoff budget, the
worker starts no provider call. It refunds the per-request attempt through
the existing unspent-attempt release and defers the request to 60 seconds
after the fresh decision time. A failed refund uses the existing pending
release recovery instead of another immediate reservation. This does not
refund the provider rate reservation or daily-budget slot, or defer a request
that existing credential or kind rules already cancel or fail.

Claim, renewal, final handoff checks and recovery retain the current injected
application-time convention. Tests for this issue coordinate workers on the
same clock. Cross-host clock consistency and skew tolerance remain owned by
[#1991](https://github.com/AiHub-Ecosystem/aihub-be/issues/1991); this change
does not satisfy that issue or remove ADR-0165's restriction on multiple
application hosts.

Lease expiry alone does not refuse settlement of a known provider outcome.
The original worker may record acceptance after its lease expires if the row
is still queued and still owned by that worker. It cannot overwrite a
replacement claimant or reopen a terminal row. Applying a live-lease predicate
to every outcome write was rejected because it would discard confirmed
acceptance before any recovery or takeover had occurred.

Protection is bounded. A worker that dies or remains paused beyond the
protection period does not retain an indefinite right to keep the row queued.
Existing recovery may settle an exhausted request as `outcome_unknown` after
protection expires. This does not promise recovery of every late provider
response after an arbitrarily long process pause. Existing attempt accounting,
provider idempotency, payload erasure and failure reporting remain in force.

Preserving every late response through indefinite protection was rejected
because a dead worker would prevent bounded recovery. A stronger provider
reconciliation protocol would require a separate design.

## Verification boundary

The table-driven database contract covers every dispatch mutation that takes
an owner or existing claim identity: the eight attempt/outcome mutations and
two failure-report settlement mutations in the dispatch store port. Coverage
must be checked against that port so a new claim-owned mutation cannot be
added without its case. Claim allocation is exercised separately; supplying
the identity for a new claim is not a stale-claim settlement.

The database contract must cover both a transition invoked after another
claimant takes over and a transition that starts before takeover, waits on a
row lock, and resumes after takeover commits. In both schedules, the stale
claimant must leave the replacement claim and its row unchanged.

Assertions include attempt and retry evidence, lease identity and expiry,
payload, first-handoff/provider-message evidence, and failure-report state.
The documented stale-call result remains specific to each mutation, including
the refund's successful no-op and first-handoff recording's `false`. Current
claimants must still be able to perform the corresponding mutations.

The overlapping schedule specifically applies to attempt reservation. The
PostgreSQL proof reproduced the defect: A's reservation read owner eligibility
before waiting on B's uncommitted replacement, then spent an attempt after B
committed because the UPDATE filtered only by the selected ID. The corrected
UPDATE rechecks queued state, owner, and the attempt cap after the lock wait,
and renews protection atomically. The regression waits for PostgreSQL's actual
lock-wait evidence before committing B, then asserts A's refusal and equality
of the complete stored row. Existing regression tests remain.

Separate cases cover renewal after expiry without takeover, the minimum
remaining handoff budget and its boundary, small batches, a slow reservation,
and exhausted/stale sweeps leaving a renewed third attempt available for
acceptance. Expiry without recovery must still allow matching-owner outcome
settlement; recovery after protection expires must remain possible.

Database proofs live under `test/db/` and run through `bun run test:db`, with
controlled clocks, explicit row-lock coordination and a provider stub. They
do not execute in `bun run verify`; type checking may still validate the
table's coverage because `tsconfig.json` includes database specs. No real
provider call is needed for these proofs.

This design reuses the existing lease and lifecycle fields. It introduces no
persisted value, schema migration or runtime configuration. Previous releases
can read the existing fields and honor a renewed lease during recovery, but
their reservation path retains the known gap. The protection is complete
only after all dispatchers run the fix; rollback to the old implementation
restores that limitation.
