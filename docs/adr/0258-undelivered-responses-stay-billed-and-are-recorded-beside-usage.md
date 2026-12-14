# ADR-0258: Undelivered responses stay billed and are recorded beside usage

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q6) for #406.
- Related issue: [#406](https://github.com/AiHub-Ecosystem/aihub-be/issues/406)
- Amends: [ADR-0016](0016-metering-boundary-and-billing-evidence.md) — a
  billed request can carry a separate record that its response was not fully
  sent
- Builds on: [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md),
  [ADR-0256](0256-store-a-returned-result-before-giving-it-up.md),
  [ADR-0257](0257-recover-unmetered-results-from-evidence-stored-with-the-result.md)

## Context

ADR-0016 writes the Metering record before the response is sent, so the
evidence is durable before the customer sees a result. A request is therefore
billed even when its response does not arrive. Nothing records whether the
response was fully sent, so how often this happens is unknown.

Today's source shows where this happens:

- **Writing.** Required-idempotency work runs on its own controller. A client
  that disconnects mid-grading does not stop it. AIHUB stores the result,
  bills a success, and writes to a closed socket. The customer can still read
  the result with a free same-key replay for 24 hours. This is the main case,
  and it occurs whenever a client's timeout is shorter than the grading.
- **Synchronous Speaking.** A client disconnect aborts the AI Service call
  through the request signal, so that request fails and is not billed. The
  remaining window lies between the provider's answer and the end of the
  write: the bounded 100 ms Metering write plus serialization.
- **What AIHUB can observe.** AIHUB sees only its own hop to nginx. nginx
  buffers proxied responses by default, so a client that leaves after nginx has
  read the full response looks delivered to the application. The nginx access
  log does not yet record whether the request completed.

The issue also listed a slow Metering insert leaving a billed success behind
a `504`. That no longer applies:

- the insert is bounded at 100 ms, and statement timeouts exist (#229, #383);
- every nginx `proxy_read_timeout` exceeds its operation's timeout, so the
  application answers its own `504` first.

## Decision

- **An Undelivered response stays billed.** This follows ADR-0257's rule that
  a result is billable when the caller can read it: a Writing caller reads it
  by replay.
  - Synchronous Speaking has no replay. Its window is left to #304, which
    decides Speaking retry and billing semantics, and this ADR's measurements
    are its input.
  - No automatic credit or adjustment is made. An operator can still issue
    one through the ADR-0097 adjustment path.
- **The application records only the exception.** For a billed request whose
  connection closes before the reply finishes, AIHUB inserts one row into a
  new append-only table keyed by `request_id`. The trigger is Fastify
  `onRequestAbort`, or a socket close while `writableFinished` is false.
  - The table is Organization-scoped, follows the retention of
    `usage_records`, and is never updated.
  - `usage_records` is never edited (#393).
  - The absence of a row means the response was sent.
  - If that insert fails, a metric counts it and the request is treated as
    delivered.
- **nginx measures the hop AIHUB cannot see.** The access log adds
  `$request_completion` and `$bytes_sent`. This is operational evidence only,
  not billing evidence.
- **Visible in two places.**
  - `aihub_billed_undelivered_total{operation}` on `/metrics`.
  - A separate "billed, response undelivered" count per operation on the
    billing statement. It is for audit only and changes no amount.

## Consequences

- A disputed charge can be answered from the statement: the request was
  billed, its response was not fully sent, and the result was replayable.
- The happy path writes nothing extra.
- The application-side record undercounts client aborts that happen after
  nginx has buffered the response. The nginx log field measures that gap.
- If #304 gives Speaking a replayable result, its undelivered responses fall
  under the same rule. If #304 decides otherwise, the recorded count sizes the
  remedy it chooses.
