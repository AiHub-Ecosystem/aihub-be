# ADR-0274: Ambiguous concurrency lease cleanup shares one bounded retry chain

- Status: Accepted
- Date: 2026-12-20
- Related issue: [#2345](https://github.com/AiHub-Ecosystem/aihub-be/issues/2345)
- Amends: [ADR-0211](0211-concurrency-permit-ownership.md), [ADR-0212](0212-renew-concurrency-permits-during-execution.md)

## Context

A concurrency acquire or release whose Redis reply is lost may already have
written a lease. Cleanup therefore has to keep trying until the lease's stale
window expires. The previous implementation gave every ambiguous request its
own timer and background-work entry. A Redis timeout burst could hold one
timer and one entry per request for 310 seconds while refusing every request.

Pre-write refusals are different: the Redis socket did not send the command, so
no lease can exist and no cleanup is needed.

## Decision

1. Each limiter process keeps at most 1,000 ambiguous lease removals pending.
   All entries share one unref'd retry timer and one background-work owner.
   One round retries every entry concurrently at the existing one-second
   interval.
2. A removal stays pending until its owner-checked release succeeds, its
   stale window expires, or shutdown ends the retry budget. Cleanup is never
   silently dropped while the entry is within the bound and the stale window
   still applies.
3. Beyond the bound, a lease is left to the stale-window ownership already
   enforced by the acquire script. The oldest pending entry is retried no
   later than that new entry's stale cutoff, so the backlog cannot extend a
   lease's recovery beyond its window.
4. Pre-write acquire refusals remain on the zero-cleanup path.
5. `aihub_gateway_concurrency_cleanup_pending` exposes the aggregate backlog.
   `aihub_gateway_concurrency_cleanup_outcomes_total{outcome}` counts
   `removed`, `retry_failed`, `stale_window_expired`, `shutdown_cancelled` and
   `backlog_full`.

## Consequences

A burst now costs bounded memory for the retained removal inputs and at most
one timer, instead of a timer per request. Retrying all entries in one round
can briefly issue a burst of Redis commands after recovery; the gateway's
existing command timeout and fail-closed admission bound each command.

The bound is per process. It is not configuration because the stale window
already provides the final recovery and 1,000 entries cover far more than one
process's normal concurrency. Raise it only with measured evidence that
legitimate ambiguity exceeds it.
