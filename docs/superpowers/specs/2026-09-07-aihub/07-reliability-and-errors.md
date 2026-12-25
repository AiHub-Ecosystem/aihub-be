# 07 — Reliability & Unified Error Model

← [Table of Contents](README.md) · [06 — Routing & Adapter](06-routing-adapter.md)

# I. Reliability

## I.1 Cascading Timeout Budgets

> **Runtime value:** Managed AIHUB nginx uses a 75-second read timeout; see
> [the deployed configuration](../../../../ops/nginx/aihub-api.conf).

```
Host nginx                 75s     must always EXCEED upstream application limits
 └─ AIHUB op.timeoutMs     60s     grading    (generation: 10s / 30s)
     └─ undici headers/bodyTimeout = remainder of the allocated budget
         └─ x-request-deadline header -> informs AI Writing how much time remains
```

The overall deadline is computed **exactly once** upon request arrival (`ctx.deadlineMs`); all subsequent pipeline steps deduct elapsed time from this single budget. Timeouts are never configured independently — otherwise, cumulative retries would easily breach the global client timeout.

Customer-facing integration docs must state explicitly: _Grading requests may take up to 60 seconds; client-side timeouts must be configured to at least 90 seconds._ If not documented in advance, clients will set default 30s timeouts and experience artificial client-side drops.

<a id="i2-retry--phân-biệt-chưa-gửi-và-không-biết"></a>
<a id="i2-retries-distinguishing-untransmitted-from-unknown-state"></a>

## I.2 Retries — Distinguishing "Untransmitted" from "Unknown State"

This principle governs our entire retry strategy, and **it does not depend purely on HTTP status codes**:

```
ECONNREFUSED / DNS resolution failure / TCP handshake reset
  -> Request NEVER reached the downstream AI Service -> Safe to retry, even expensive generative POSTs

Timeout after request dispatch / connection reset mid-flight
  -> UNKNOWN whether the model began inference -> Default: DO NOT retry
```

| Failure Scenario                         | Retry?                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Connection failure (`ECONNREFUSED`, DNS) | Yes, maximum 2 attempts                                                                                                  |
| `503` with valid `Retry-After`           | At most 1 retry only when the operation's AI Service contract proves replay cannot start duplicate grading; otherwise no |
| `502`, `500`                             | At most 1 retry for `GET` operations only; POST never retried blindly                                                    |
| Timeout after dispatch                   | **No** — see [§I.5](#i5-timeouts-and-idempotency-keys-avoiding-double-charges)                                           |
| Any `4xx` client error                   | Never — retrying client errors is useless                                                                                |
| Circuit breaker open                     | No, fail immediately with 503                                                                                            |

### Backoff Strategy: Full Jitter

```ts
const delay = Math.random() * Math.min(2_000, 200 * 2 ** attempt);
if (Date.now() + delay + expectedMs > ctx.deadlineMs) throw lastError; // abandon if budget exhausted
```

Full jitter (randomized uniformly **from 0**) instead of fixed exponential plus jitter: when AI Writing recovers from an outage, synchronous retries would hammer it back down. Randomizing from zero disperses retry spikes evenly.

For an explicitly safe `503` replay, `Retry-After` is a minimum wait. Add bounded jitter of `random() * min(1_000, 0.1 * retryAfterMs)` and retry only when that whole delay plus the expected attempt fits the remaining deadline. The operation opts in only after its AI Service contract and a regression establish that the replay cannot duplicate grading or provider work. No current operation opts in.

If cancellation or the deadline wins while Redis reserves a retry, stop the caller's wait and do not send another request. A Redis command already in flight may still consume its operation or service token; do not refund it or treat the reservation as proof of provider dispatch. The budget is conservative admission control, not dispatch evidence.

Max 1–2 retries + circuit breakers limits downstream load amplification to at most 2x.

<a id="i3-circuit-breaker--opossum-key-theo-operation"></a>
<a id="i3-circuit-breaker-opossum-keyed-by-operation"></a>

## I.3 Circuit Breaker — `opossum`, Keyed by Operation

```ts
new CircuitBreaker(call, {
  errorThresholdPercentage: 50,
  volumeThreshold: 20, // do not trip on initial low-sample blips
  resetTimeout: 30_000, // wait 30s before sending a probe canary request
  timeout: false, // undici handles network timeouts; avoid duplicate timers
});
```

**Never roll custom circuit breakers.** Correct breakers require rolling statistical windows and a half-open state that permits strictly **one** trial request through. Custom implementations frequently leak hundreds of concurrent requests in half-open state, crashing recovering services immediately.

**Keyed by `operation`, not by `downstream`.** If `/grading-feedback-task1` is failing while another AI Writing operation is healthy, a service-wide breaker would needlessly take down the healthy grading path. Same amount of code, vastly superior fault isolation.

**Only 5xx / timeouts / transport connection faults, and downstream `401` / `403`, count as failures.** Other `4xx` responses from downstream **never** count — the service is healthy; the client simply submitted invalid parameters. Counting those would allow a single client sending invalid payloads to trip the circuit breaker and knock out service for **all other customers**. `401` and `403` are the exception: they mean the service rejected AIHUB's own credential, not the customer's input, so every request fails and the breaker opens (`isDownstreamFault`, #845). `408` and `425` do not count.

Local admission refusals marked `ai_service:bulkhead_exhausted`, and dispatches refused for their AI Service Dispatch Fair Share (`dispatch:fair_share_exceeded`, ADR-0218), do not count toward the circuit breaker: they were never sent to the provider. Pre-send transport faults such as connection refusal still count as provider failures.

A breaker refusal returns `503 AI_SERVICE_UNAVAILABLE`. The `retry_after_ms` hint adds 0–999 ms of jitter to the remaining open-state cooldown, or to a 1 s base while the half-open probe is in flight (#1473).

## I.4 Idempotency — Full Lifecycle

```
fingerprint = sha256( canonicalJSON(validatedBody) + actorId )
```

Hashing occurs **after validation and canonical normalization** (keys sorted alphabetically), never on raw request bytes — otherwise whitespace discrepancies cause false `409` conflicts. `actorId` is incorporated because identical keys used across two different students represent distinct business operations.

State machine and race handling: see [03 §E.4](03-database.md#e4-handling-idempotency-race-conditions-without-distributed-locks).

### 4xx Errors PURGE the Idempotency Record

```ts
if (status >= 400 && status < 500) await idem.delete(key);
```

If a client sends an invalid payload, fixes their typo, and retries with the same idempotency key: persisting the 4xx failure would permanently lock them into `409 IDEMPOTENCY_CONFLICT`. **No model costs were incurred for 4xx requests**, so there is nothing financial to protect. Purging allows immediate re-submission.

A downstream `401` or `403` is the exception: it is AIHUB's fault, so it is handled like a `5xx` and the attempt is marked failed, not purged (#845). A downstream `408` or `425` is purged like any other `4xx`.

24-hour retention per D1 §26; nightly cron cleans `DELETE WHERE expires_at < now()`.

<a id="i5-timeout--idempotency-key-không-mất-tiền-hai-lần"></a>
<a id="i5-timeouts-and-idempotency-keys-avoiding-double-charges"></a>

## I.5 Timeouts & Idempotency Keys: Avoiding Double Charges

Direct consequence of [06 §H.7](06-routing-adapter.md#h7-client-aborts-mid-request-financial-handling), resolving our thorniest edge case.

When an operation times out and the request **carried an `Idempotency-Key`**:

```
1. Return 504 AI_SERVICE_TIMEOUT immediately to the client
2. BUT do not abort the downstream AI Writing call — allow it to finish in background
3. Upon downstream completion -> write result to idempotency_records, state = completed
4. When the client retries with the same key -> return the cached result WITHOUT calling the model again
```

The monetary charge was already incurred on the initial dispatch. Aborting mid-stream loses both the money and the output, forcing the client's retry to spend tokens all over again. **Allowing it to complete charges the customer exactly once.**

Safety boundary: background execution is strictly aborted if it exceeds `2 × timeoutMs`, and terminates on process recycling during deployments. If aborted, the record expires and allows clean retry — worst-case single charge, never stuck.

Requests without an idempotency key are aborted immediately to conserve tokens.

## I.6 Bulkheads & Load Shedding

> **Runtime value:** The downstream pool uses 10 connections per origin; see
> [the client configuration](../../../../src/modules/gateway/infrastructure/downstream-http.client.ts).

Handled naturally via architecture documented in [04 — Redis](04-redis.md):

- Per-organization concurrency limits (Redis sorted set) — prevents single-tenant monopolization.
- No local in-flight backstop: under [ADR-0116](../../../adr/0116-post-result-grading-completion-timing.md) a graded request needs a verified Redis permit, so a Redis outage refuses grading with `503 REDIS_UNAVAILABLE` instead of capping it (see [04 §F.5](04-redis.md#f5-what-happens-when-redis-dies-item-by-item-decisions)).
- Full AI Service slots refuse only the work that does not fit, through the [AI Service Dispatch Fair Share](../../../adr/0218-ai-service-dispatch-fair-share.md). When AIHUB's own event loop stalls, it refuses `best-effort` routes before reading the body ([ADR-0280](../../../adr/0280-full-ai-service-slots-refuse-only-the-excess.md)).
- Undici pool `connections: 10` per downstream — establishes hard ceilings on concurrent load to AI Writing.

---

## I.7 Object storage degraded mode

The [degraded-mode matrix](14-degraded-mode-matrix.md) is the canonical
cross-dependency contract. The rows below retain the object-storage request and
operator bounds used by that matrix.

This is the object-storage row of the dependency matrix tracked in
[#372](https://github.com/AiHub-Ecosystem/aihub-be/issues/372), implemented by
[#747](https://github.com/AiHub-Ecosystem/aihub-be/issues/747). The remaining
dependencies and their decisions stay with #372.

| Seam                                                                                                            | Down, slow, or unreachable storage                                                                                                                                                                                                   | Client answer                                                                                                                                                                                                                                                                                       | Signal and rationale                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Avatar completion/replacement/removal; Speaking Audio completion; Writing chart inspection/publication/deletion | Give up on connection establishment after 1 s and waiting for response headers after 5 s. Every network call and streamed body read also receives the same request signal, ending at the 10 s ingress deadline or caller disconnect. | `503 AVATAR_STORAGE_UNAVAILABLE`, `SPEAKING_AUDIO_STORAGE_UNAVAILABLE`, or `WRITING_CHART_STORAGE_UNAVAILABLE`, with `retryable: true` and a `retry_after_ms` of 1000–1999 ms (#1352).                                                                                                              | `aihub_object_storage_failures_total{reason}` records `connection_timeout`, `request_timeout`, `connection_refused`, `deadline`, `cancelled`, or `unavailable`. A stalled dependency cannot hold the caller and socket indefinitely. |
| Operator Avatar, Speaking Audio, and Writing chart sweeps                                                       | Separate client budget: 3 s connection establishment, 30 s response-header timeout, and a 30 s signal per storage operation/page, including body reads.                                                                              | Command fails or reports a failed cleanup according to its existing sweep policy; durable cleanup state is kept for retry.                                                                                                                                                                          | The same failure counter; longer limits permit background cleanup without borrowing an HTTP caller's budget.                                                                                                                         |
| Upload/playback URL signing                                                                                     | Local signing; no storage call is made.                                                                                                                                                                                              | Avatar and Writing chart signing failures keep their existing answer. Speaking sample audio answers `503 SPEAKING_AUDIO_STORAGE_UNAVAILABLE`, `retryable: true`, with the 1000–1999 ms hint (#373): the sample is unreadable until signing works, so a fault on our side would be the wrong answer. | No network timeout applies.                                                                                                                                                                                                          |

Both client profiles explicitly use one SDK attempt (`maxAttempts: 1`): callers
retry the existing idempotent completion or cleanup flow, and SDK backoff cannot
extend the budget. A per-process pool of 16 sockets per origin limits load on the
shared store. `aihub_object_storage_queued_requests` exposes calls waiting for a
socket; queue time consumes the call's connection/request deadline. Review this
gauge before increasing the pool size. Neither metric carries object keys,
signed URLs, credentials, or caller identifiers. Raw SDK errors stay in the
unlogged error cause; only a bounded failure reason is recorded.

The body signal is necessary because the Node HTTP handler clears its request
timer when response headers arrive. Client configuration follows the
[AWS timeout documentation](https://github.com/aws/aws-sdk-js-v3/blob/main/UPGRADING.md)
and [socket-pool guidance](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/node-configuring-maxsockets.html);
`throwOnRequestTimeout: true` makes the configured request timeout reject rather
than merely warn.

## I.8 Postgres degraded mode

The [degraded-mode matrix](14-degraded-mode-matrix.md) is the canonical
cross-dependency contract. The rows below retain the Postgres driver bounds and
point to the distinct application seams that classify those failures.

The Postgres row of the #372 matrix, decided in
[ADR-0118](../../../adr/0118-postgres-outage-answers-retryable-503.md) and
proven by `test/db/tenant-isolation/fault-injection/postgres/postgres-fault.spec.ts`
(#328).

| Postgres                                 | Bound                                                                                  | Client answer                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Refusing or unreachable                  | `connectionTimeoutMillis` (1 s) per new connection                                     | `503 DATABASE_UNAVAILABLE`, `retryable: true`, `retry_after_ms: 1000–1999` |
| Not answering an open connection         | Client `query_timeout`: the pool's `statement_timeout` plus 1 s (5 s on request paths) | `503 DATABASE_UNAVAILABLE`, `retryable: true`, `retry_after_ms: 1000–1999` |
| Answering, but a statement or lock waits | Server `statement_timeout` (4 s) and `lock_timeout` (1 s) on request paths             | `503 DATABASE_UNAVAILABLE`, `retryable: true`, `retry_after_ms: 1000–1999` |
| Slow but answering                       | Served; each round trip adds its delay until one of the bounds above fires             | The normal answer                                                          |

`retry_after_ms` is jittered (#1352): `outageRetryAfterMs` in
`src/common/errors/retry-jitter.ts` adds 0–999 ms to the 1000 ms base, so every
answer above carries 1000–1999 ms and a matching `Retry-After`. Refused callers
that honour the hint come back spread over a second rather than in one wave on
a pool that has just reconnected.

A cached API key keeps authenticating for the rest of its cache TTL, because
the cache answers before Postgres is asked. When Postgres returns, the pool
drops broken connections and reconnects; no connection stays checked out.

The seams that wrap a driver failure in their own `AppError` classify it before
answering, because the filter's outage mapping cannot see past a code that says
`INTERNAL_ERROR` (#373). Identity repository errors go through
`identityStoreUnavailable`, which now maps a lock or statement timeout as well
as an unreachable server, so an Organization mutation answers the same 503
rather than `500`; idempotency storage, dispatch-attempt evidence
(`beginAttempt`), and Sandbox dispatch admission answer `DATABASE_UNAVAILABLE`
for an outage and keep `INTERNAL_ERROR` for a fault that is not one; the filter
still rescues an already-wrapped `INTERNAL_ERROR` whose cause names an outage.

---

# J. Unified Error Model

## J.1 Error Response Envelope

```json
{
  "error": {
    "code": "AI_SERVICE_TIMEOUT",
    "message": "AI service did not respond in time",
    "request_id": "req_01J8...",
    "retryable": true,
    "retry_after_ms": 2000
  }
}
```

**Never leaked externally:** stack traces, internal URLs, database error messages, upstream model/provider identities, raw downstream vendor exceptions.

<a id="j2-danh-sách-mã-lỗi-v1"></a>
<a id="j2-error-code-inventory-v1"></a>

## J.2 Error Code Inventory v1

| HTTP Status | Error Code                      | Condition                                         | Retryable                                            |
| ----------: | ------------------------------- | ------------------------------------------------- | ---------------------------------------------------- |
|         400 | `INVALID_REQUEST`               | Schema violation, unknown properties              | No                                                   |
|         401 | `UNAUTHORIZED`                  | Missing or invalid API key                        | No                                                   |
|         401 | `USER_IDENTITY_REQUIRED`        | User-scoped operation lacks user identity         | No                                                   |
|         401 | `INVALID_USER_IDENTITY`         | Bad signature, expired, or invalid claims         | No                                                   |
|         403 | `FORBIDDEN`                     | Insufficient scopes / entitlements                | No                                                   |
|         403 | `ENVIRONMENT_NOT_ALLOWED`       | API key not authorized for this environment       | No                                                   |
|         404 | `NOT_FOUND`                     | Endpoint or resource does not exist               | No                                                   |
|         409 | `IDEMPOTENCY_CONFLICT`          | Reused key with divergent payload or in-flight    | In-flight only, after the jittered 2–3 s hint (#403) |
|         413 | `PAYLOAD_TOO_LARGE`             | Exceeds operation `maxBodyBytes`                  | No                                                   |
|         422 | `AUDIO_UNREADABLE`              | AI Speaking could not decode the audio (#248)     | No                                                   |
|         429 | `RATE_LIMITED`                  | Breached AIHUB per-minute rate limit              | Yes                                                  |
|         429 | `CONCURRENCY_LIMIT`             | Too many simultaneous in-flight requests          | Yes (immediate)                                      |
|         429 | `QUOTA_EXCEEDED`                | Monthly allocated quota depleted                  | Next month                                           |
|         502 | `AI_SERVICE_ERROR`              | Downstream returned 5xx, 408, or 425              | Potentially                                          |
|         502 | `AI_SERVICE_CONTRACT_VIOLATION` | Downstream returned unparseable shape             | No                                                   |
|         503 | `AI_SERVICE_UNAVAILABLE`        | Downstream unreachable, 401/403, or breaker open  | Yes                                                  |
|         503 | `AI_SERVICE_THROTTLED`          | Downstream or underlying LLM provider throttled   | Yes                                                  |
|         503 | `AUTH_ARGON2_CAPACITY`          | Bounded password-hash queue is full or timed out  | Yes                                                  |
|         503 | `DATABASE_UNAVAILABLE`          | Postgres unreachable, unanswered, or timed out    | Yes                                                  |
|         503 | `IDENTITY_PROVIDER_UNAVAILABLE` | Unable to fetch customer's JWKS keys              | Yes                                                  |
|         503 | `REDIS_UNAVAILABLE`             | Graded Redis admission or concurrency unavailable | Yes                                                  |
|         503 | `RETRY_BUDGET_UNAVAILABLE`      | Reserved, no longer emitted (ADR-0116)            | Yes                                                  |
|         504 | `AI_SERVICE_TIMEOUT`            | Operation exceeded deadline budget                | Only with Idempotency-Key                            |

### Six Error Codes Added Beyond Initial D1 Specs

Added to D1 §25 prior to freezing: `USER_IDENTITY_REQUIRED`, `ENVIRONMENT_NOT_ALLOWED`, `PAYLOAD_TOO_LARGE`, `CONCURRENCY_LIMIT`, `AI_SERVICE_CONTRACT_VIOLATION`, `IDENTITY_PROVIDER_UNAVAILABLE`.

Issue #156 added `IDENTITY_CONFIG_REQUIRED` after the D1 freeze; ADR-0053 (#167) removed it. An Organization without an active identity configuration now grades with a Declared User ID, so a missing configuration is no longer an error. `INVALID_USER_IDENTITY` carries a mode-specific message: the End-User ID rule in declared mode, and "a valid Signed User Assertion is required" in signed mode, without disclosing which verification check failed.

Most critical addition: **`AI_SERVICE_CONTRACT_VIOLATION`**. When AI Writing silently alters its response schema without notifying us, this must be distinguished from transient infrastructure failure. Grouping it under `AI_SERVICE_ERROR` prompts operators to chase phantom network bugs when the real cause was an unannounced downstream deploy.

**`IDENTITY_PROVIDER_UNAVAILABLE`** is also distinct: this is neither a client authentication error (returning 401 would prompt useless client key rotation) nor a failure of the AI service itself.

### Preserving D1's Disambiguation Principles

```
Client breaches AIHUB rate limit     -> 429 RATE_LIMITED
Organization exhausts quota           -> 429 QUOTA_EXCEEDED
Downstream AI Service / LLM throttled -> 503 AI_SERVICE_THROTTLED   ← NEVER return 429
```

Sending 429 when downstream LLMs throttle leads customers to believe they breached their own contract tier, prompting them to needlessly attempt client-side backoff.

## J.3 Centralized Error Handling

```
Global ExceptionFilter
 ├─ AihubError            -> uses explicitly mapped code/status
 ├─ Fastify schema error  -> INVALID_REQUEST + JSON path to invalid property
 ├─ undici / opossum error-> DownstreamErrorMapper (shared across all adapters)
 └─ Unhandled exceptions  -> INTERNAL_ERROR. An Unexpected Fault Record
                             (exception class and stack frames, route template,
                             request ID, runtime tier, request environment,
                             deployed commit) is captured to the configured
                             error-tracking destination (#465). Exception
                             message/cause text and request content never
                             leave the process; there is no full stack logging
                             to the application log.
```

**Controllers never craft custom error responses. Adapters never throw raw HTTP exceptions.**

<a id="j4-internal-downstream-error-us08"></a>

## J.4 Internal Downstream Error Telemetry (US08)

Internal logs retain comprehensive diagnostics for AIHUB developers, and **strictly here**:

```json
{
  "request_id": "req_01J8...",
  "ai_service": "ai-writing",
  "downstream_status": 503,
  "downstream_error_code": "MODEL_NOT_READY",
  "downstream_message": "Model worker unavailable",
  "downstream_ms": 30120,
  "private_endpoint": "/grading-feedback-task1"
}
```

**`downstream_error_code` and `downstream_message` are illustrative examples.** The live AI Writing service returns raw `{"detail": "..."}` without error codes, so `HttpOperationDispatcher` records `null` for both fields today. Populating them accurately requires a standardized downstream error contract, followed by fixture capture and implementing `parseError` in `DownstreamAdapter`. The historical D1 proposal is in `docs/history/aihub-deliverable-1-historical-contract.md` US10.

---

→ Next: [08 — Metering & Observability](08-metering-and-observability.md)
