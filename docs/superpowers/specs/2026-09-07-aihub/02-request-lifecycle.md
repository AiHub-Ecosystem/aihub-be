# 02 — Request Lifecycle

← [Table of Contents](README.md) · [01 — Context & Stack](01-context-and-stack.md)

## D.1 Pipeline — Deliberate Execution Order

> **Runtime correction for §D.1–D.3:** These sketches predate the current
> graded-request chain. Fastify parses JSON before Nest guards; use the order
> defined by [ADR-0057](../../../adr/0057-graded-request-order-is-a-declared-contract.md)
> and [`GradedRequest`](../../../../src/modules/identity/shared/presentation/access-control/graded-request.decorator.ts).
> Concurrency is acquired before idempotency. The interceptor records usage
> for internal metering; public success responses omit `meta.usage`
> ([ADR-0016](../../../adr/0016-metering-boundary-and-billing-evidence.md),
> [envelope implementation](../../../../src/common/http/success-envelope.ts)).

Guiding principle: **cheap operations first, expensive operations later; fail closed**.

```
 1. request_id (ULID) + start timer          middleware, zero I/O
 2. environment <- Host header               middleware, zero I/O
 3. IP-level guard (counts auth failures)    Redis
 4. API Key auth                             Redis cache -> Postgres
 5. environment binding check                in-memory, from step 4
 ─────────── only here is the tenant organization known ───────────
 6. parse + validate body (JSON Schema)      Fastify, bodyLimit per operation
 7. User Assertion verify                    JWKS cache -> signature verification
 8. effective scope = entitlement ∩ key scope
 9. authorize(operation.required_scope)
10. rate limit + quota + concurrency         Redis
11. idempotency check                        Postgres
════════════════ COST / MONETIZATION BOUNDARY ════════════════
12. resolve downstream + buildRequest
13. mint internal JWT (TTL 60s)
14. HTTP call via undici (timeout + circuit breaker)
15. parseResponse / mapError
16. record usage_records
17. package response { data, meta }
```

### Three rationales for this order

**Auth (4) before body validation (6).** Malformed junk requests lacking a valid key get rejected right after reading headers — zero wasted effort parsing 20KB of JSON. This is also why `bodyLimit` is configured per operation rather than globally.

**Step 3 exists because step 4 is the brute-force attack surface.** An organization-scoped rate limit cannot protect against someone actively _guessing_ keys — at that stage the tenant organization has not been identified. A preliminary IP guard is required, and it only counts **failures**, so legitimate customers will never trigger it even when bursting 50 RPS from a single IP.

**The line after step 11 is the "Cost Boundary".** Everything above the line must fail fast and cheaply; everything below the line may invoke models and incur actual monetary expense. Idempotency **must** reside immediately above the line, never below it.

## D.2 Mapping to NestJS

Maps nearly 1-to-1 with NestJS's native execution lifecycle, requiring no bespoke framework.

| Step       | Nest construct                                        |
| ---------- | ----------------------------------------------------- |
| 1, 2       | Middleware                                            |
| 3, 4, 5    | `ApiKeyGuard`                                         |
| 7, 8, 9    | `UserIdentityGuard` → `ScopeGuard`                    |
| 10         | `RateLimitGuard`                                      |
| 6          | Pipe (executes after Guards — exactly as intended)    |
| 11, 16, 17 | Interceptor (wraps handler)                           |
| 12–15      | Service: Registry → Adapter → Dispatcher → HttpClient |
| error      | Single centralized `ExceptionFilter`                  |

Controllers merely declare operations and invoke the dispatcher. **No controller ever inspects raw request headers** — identity is normalized into `RequestContext` by upstream guards.

## D.3 Lifecycle 1 — Successful Synchronous Request

`POST /v1/ielts/writing/task1/grade`

```
Customer BE ──X-API-Key, X-User-Identity, Idempotency-Key──► AIHUB
                                          t0 ─┐ request received
   req_01J... ; env=production                │  body parse + steps 1-11
   org_abc ; actor=student_123                │
   scope OK ; quota OK ; idem: not seen       │
                                          t1 ─┤ gateway dispatch admitted
   ──Bearer <internal JWT, exp=t1+60s>──► ai-writing        │
       POST /grading-feedback-task1                         │ downstream_ms
   ◄── { ...fields, usage{}, metrics{} } ──                 │
                                          t2 ─┤ downstream response received
   splitEnvelope -> parseResponse
                                          t3 ─┤ total_ms sampled
   await metering finalization -> write usage_records
                                          t4 ─┘
◄── 200 { data, meta{ request_id, timing } }

total_ms = t3-t0    admission_ms = t1-t0
downstream_ms = t2-t1    gateway_overhead_ms = total - downstream
```

The shared monotonic clock starts in Fastify's first `onRequest` hook, before
body parsing, cookie parsing, and the Nest guard chain. `admission_ms` is
captured after idempotency resolution, at the dispatch boundary, or when a
pre-dispatch refusal is handled. A replay that avoids dispatch has no
`admission_ms`. For a metered success, `total_ms` is sampled when the result is
ready, before usage-record finalization; the response timing, durable usage
record, completion log, and operation-labeled histogram reuse that sample. For
failures, it is sampled when the refusal is handled, before finalization. Both
exclude usage-record persistence and response delivery, so they are not
client-observed end-to-end latency. Requests without Metering evidence sample
`total_ms` in the completion hook.

Timing definitions conform strictly to D1 §14 and target architecture §17.1. We do not assume `total_ms = gateway_overhead_ms + ai_processing_ms`, because `downstream_ms` includes network transmission and overhead within the AI Service itself.

## D.4 Lifecycle 2 — Downstream Failure

```
   ──► ai-writing ─╳─ ECONNREFUSED / 503 / timeout
                    │
       circuit breaker records failure (ONLY 5xx/timeout/connection error)
                    │
       retry ONLY if the request was never transmitted  (see 07 §I.2)
                    │
       503 AI_SERVICE_UNAVAILABLE  /  504 AI_SERVICE_TIMEOUT
       idempotency: 5xx -> failed (permits retry) ; 4xx -> DELETE record
       usage_records: outcome=downstream_error, usage=null
                    ▼
◄── { error: { code, message, request_id, retryable, retry_after_ms } }

Internal logs retain: private_endpoint, downstream_status, downstream_error_code, downstream_ms.
The client never sees any of these fields.
```

## D.5 Lifecycle 3 — Async Media (Phase 4, Contract Frozen Now)

> **Superseded routes (2026-11-08):** [ADR-0159](../../../adr/0159-async-speaking-grading-job-on-v2-with-bullmq.md) places the job at `POST /v2/ielts/speaking/grading-jobs` and `GET /v2/ielts/speaking/grading-jobs/{job_id}`, and replaces the separate reconciler with one sweep. The Postgres-is-source-of-truth rule below still holds.

```
POST /v1/speaking/grade
  -> write jobs(status=queued) to Postgres   ← source of truth
  -> push job id to BullMQ                   ← execution queue only
  -> 202 { data: { job_id, status: "queued" } }

worker: jobs.status=running -> AI Speaking -> jobs.status=succeeded + result

GET /v1/jobs/{job_id}
  -> 200 { data: { job_id, status, result?, error? } }
```

**Rule that must be locked in immediately, even though implementation is in Phase 4:**

> The `jobs` table in Postgres is the **source of truth** for all jobs. Redis/BullMQ is merely an ephemeral execution queue.

Losing Redis means losing the transient execution queue, not the actual jobs — a background reconciler scans `jobs` stuck in `queued` status past a threshold and reenqueues them. If job state lived only in Redis, a single Redis outage would permanently drop student essay submissions, resulting in unrecoverable customer data loss.

Freezing the async contract now in D1 ensures that onboarding Speaking later requires no breaking changes to the public API — even if implementation is distant.

---

→ Next: [03 — Database](03-database.md)
