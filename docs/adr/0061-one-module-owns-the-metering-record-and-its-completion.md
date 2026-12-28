# ADR-0061: One module owns the Metering record and its completion

- Status: Accepted; timing clauses amended by [ADR-0089](0089-ingress-based-request-timing.md); a recovery sweep added as a second writer by [ADR-0257](0257-recover-unmetered-results-from-evidence-stored-with-the-result.md); evidence settles only on a durable row (amended 2026-12-24, #945); timed-out writes are followed before reporting loss (amended 2026-12-28, #2605)
- Related issue: #181
- Related: [ADR-0016](0016-metering-boundary-and-billing-evidence.md), [ADR-0057](0057-graded-request-order-is-a-declared-contract.md), [ADR-0058](0058-concurrency-permit-is-acquired-and-released-by-one-unit.md)

A Metering record was assembled by side effect from four modules through a
module-level `WeakMap` keyed on the request, with fourteen optional fields and
no file that listed the lifecycle. Two callers raced to finish it and the
first one won, which was the only thing preventing a double write. The
request identity, the end-user actor, dispatch telemetry, and quota admission
were each recorded by whichever module happened to run first, and the record's
required shape was checked only where the record was consumed, fourteen
optional fields later.

The metering module owns the record, its vocabulary, and a single completion
path. The evidence one request has gathered lives on the request itself
(`request.aihubMetering`), in the same style as `aihubAuth`, `aihubIdentity`,
and `aihubConcurrency`, so there is no module-level mutable state left to
share. A required shape is validated where the record is built rather than
accumulated as optional fields, and the completion path is the only thing
that can claim a request, so two callers can no longer compete for it: the
race is settled inside one module instead of being visible across four. The
port and the Metering status vocabulary move out of the cross-cutting tree
into the metering business module, and the cross-cutting tree returns to
cross-cutting primitives. A request that never authenticates has no Metering
record, which is a business decision carried by ADR-0016 rather than a
side effect of validation; the completion path states it explicitly.

## Considered options

Keeping the cross-cutting store and only relocating it was rejected: it moves
the file without changing either of the two properties the issue exists to
fix, because the store stays module-level mutable state and the record is
still assembled by side effect. A request-scoped Nest provider was rejected:
the evidence is already attached to the request, so a second scope would
manage the same per-request lifetime for no gain. Letting the guards write
only the request fields they already own, with metering reading them back at
completion time, was rejected because the quota admission facts have nowhere
else to live and three guards would each become a second source of truth.
Leaving the writers in `common` was rejected because it makes the dependency
point inward, from the cross-cutting tree to a business module, and the port
it would need to reach for is one only metering owns.

Where the two callers of completion go was the sharper question. Keeping the
success envelope and the exception filter in `common` and importing the
metering port from there was rejected for the same reason: it creates exactly
the inward dependency this record is trying to remove, and it would do so
without any rule noticing. Moving only the interceptor was rejected because
the filter would keep the dependency alone. Splitting each file so the
cross-cutting half stayed in `common` and the metering half moved was
rejected because the token would then have to live in `common`, contradicting
the port's new home. Both callers therefore move into the metering module
beside the single completion path they call, and the global exception filter
is registered from its new home.

## Consequences

The metering port, the Metering status vocabulary, the telemetry normalizers,
and both completion callers live in the metering module, and the
cross-cutting `request-metering` tree is removed. A dependency-cruiser rule
forbidding `src/common` from importing `src/modules` enforces that boundary
from now on; without it the inward dependency could return unnoticed.

Evidence is created lazily, so the request-start metering hook is no longer
needed. The timing behavior originally chosen here was later amended by
ADR-0089: success and failure now share the Fastify ingress clock, while
`admission_ms` records the pre-dispatch interval separately.

The one-call-twice case is still covered by a behaviour test that calls the
filter twice and asserts a single record, so the guarantee is proven at the
boundary rather than against the claiming mechanism.

## Amendment (2026-12-24, #945): settled means the row is durable

Evidence was marked settled before its write, and the finalizer swallowed
insert failures. A request whose usage row was lost looked recorded.

- `finalize` reports what became of the row: `landed`, `failed` or `timeout`.
  It still never rejects because of a failed write, so the customer response
  does not change.
- Only `landed` settles the evidence. A timed-out insert may still land, so it
  counts as unconfirmed.
- Two callers still cannot write one request at once: the second waits for the
  write in flight.
- After a write that did not land, the next completion call writes the first
  completion again. The first completion decides the record, so an error raised
  after a successful grading cannot replace the charge. The insert keeps one
  row per request ID and the quota counter counts a request once.
- A background completion whose row did not land rejects and stays unsettled.
- When AIHUB cannot record who owns a synchronous Speaking result, the request
  now leaves its non-billable record, with the usage the provider reported.
  ADR-0016 already asked for one record per authenticated request.

Durable recovery is unchanged. The sweep of ADR-0257 rebuilds the row for a
result AIHUB stored. Synchronous Speaking stores no result, so a usage row lost
after a successful synchronous Speaking grading is reported by
`aihub_metering_write_failed_total` and has no source to rebuild it from.

## Amendment (2026-12-28, #2605): timed-out writes are followed before reporting loss

A write that missed the 100 ms bound used to be counted and logged as lost at
once, even when it committed later, and a late failure never released the quota
unit it counted.

- `finalize` still stops waiting at the 100 ms bound, returns `timeout`, and
  observes `aihub_metering_write_duration_seconds{outcome="timeout"}` at the
  bound. Only `landed` settles the evidence.
- After returning `timeout`, `MeteringService` keeps following the running
  insert in the background. A late landing reports no loss and keeps the quota
  unit.
- If the insert fails late, `MeteringService` repeats the idempotent
  `ON CONFLICT (request_id) DO NOTHING` insert once. If that repeat lands —
  including when another finalization already stored the row — nothing is lost
  and the quota unit stays.
- Only when both the late insert and its repeat fail does `MeteringService`
  increment `aihub_metering_write_failed_total{reason="timeout"}`, emit
  `metering_write_failed` with `reason="timeout"`, and release the quota unit
  when this finalization counted it.
- Known limit: a process that dies before the insert settles leaves no loss
  log. Stored results remain covered by the ADR-0257 recovery sweep.
