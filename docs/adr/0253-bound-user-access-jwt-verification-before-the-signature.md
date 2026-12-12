# ADR-0253: Bound User Access JWT verification before the signature is checked

- Status: Accepted
- Date: 2026-12-13
- Related issue: [#2397](https://github.com/AiHub-Ecosystem/aihub-be/issues/2397)
- Amends: [ADR-0206](0206-bearer-request-rate-limit-fails-open.md) and [ADR-0229](0229-spend-bearer-budget-before-authoritative-reads.md), only where they say a token that never verified spends nothing
- Related: [ADR-0086](0086-trust-single-nginx-hop-for-caller-ips.md), [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md), [ADR-0203](0203-authentication-caller-budgets-group-ipv6-prefixes.md), [#455](https://github.com/AiHub-Ecosystem/aihub-be/issues/455), [#472](https://github.com/AiHub-Ecosystem/aihub-be/issues/472), [#575](https://github.com/AiHub-Ecosystem/aihub-be/issues/575)

## Context

`UserAccessJwtGuard` spends the Bearer Request Rate Limit only after the token
verifies, because that budget is keyed by the verified user (ADR-0229). A
well-formed RS256 token carrying the configured `kid` and a wrong signature
therefore reaches `jwtVerify` on every attempt and is never counted. The
checked-in nginx configurations have no general request-rate directive, so
nothing else bounded how much verification work one caller could request
(OWASP API4:2023). ADR-0229 named this residual exposure and left it to #455
and #575, which are still open.

## Decision

The guard asks a process-local admission before every verifier call, on Bearer
and DPoP routes alike. It decides from trusted context only, never from the
unverified token, its claims, or a header the caller writes.

- **Per-address budget.** Each attempt spends one unit from a budget keyed by
  `authCallerGroup(request.ip)`: Fastify's trusted peer address, an IPv6 caller
  grouped by its /64 (ADR-0203). The budget is 120 attempts per fixed 60-second
  window. When the token verifies and, for DPoP, its proof verifies and its
  replay claim succeeds, the unit is refunded. Only refused verification work
  stays charged. A refund for a window that has closed is dropped. An exhausted
  address receives `429 RATE_LIMITED` with `Retry-After`, built by the shared
  ADR-0096 refusal and counted on `aihub_rejected_total{reason="rate_limit"}`.
  The verifier is not called, so even a valid token from that address waits
  out the window.
- **Process capacity.** At most 256 verifications run at once in a process.
  Past that, the request answers retryable `503 SERVICE_OVERLOADED` with a
  one-second `Retry-After`, counted as `reason="concurrency"`. It neither
  queues nor spends the address budget.
- **After admission nothing changes.** For an admitted request with a valid
  token, the guard keeps the existing order: DPoP proof, Bearer budget,
  account status, revocation.

### Callers

- **Direct caller (no proxy).** The socket peer address.
- **Through nginx.** The address nginx appended, resolved by the single trusted
  hop (ADR-0086). `X-Forwarded-For` entries the client wrote are never read.
- **Customer Web BFF.** The BFF's own peer address. `X-AIHUB-End-User-IP` is
  not trusted here: on Bearer routes it is honoured only behind the
  client-secret guard, which runs after this one. The BFF presents tokens AIHUB
  minted for it (ADR-0081), so its traffic verifies and is refunded. ADR-0081
  has the BFF reuse a token only until shortly before it expires, so a
  conforming BFF sends no expired tokens. A BFF that sends more than 120
  refused tokens in a minute, expired ones included, puts every user behind
  its address on `429` for the rest of that window.
- **Shared NAT or proxy.** One budget per address (or /64). A client that sends
  forged tokens can lock out that address's correct clients until the window
  ends. Valid traffic from the address spends nothing. This is the trade-off
  ADR-0096 already accepts for `login_ip`.

### State

- **Memory.** At most 10,000 caller groups are tracked. When the cap is
  reached, the oldest is forgotten first. An address whose attempts are all
  refunded is removed at once, so steady valid traffic holds no entries.
- **No Redis.** The cost being bounded is this process's CPU, so the state
  lives in the process. A Redis outage changes nothing. A restart starts every
  address with a fresh window.
- **Multiple processes.** Each serving process has its own budget and its own
  cap. The deployment-wide ceiling is the per-process limit times the number of
  processes serving, which is also how the CPU it protects scales.
- **Redaction.** Limiter keys are caller groups. No token, signature or
  unverified claim enters a key, a log or a metric label.

## Measurement

`bun run measure:user-access-verification-admission` runs the real guard and
the real RS256 verifier in one process, with in-memory account, revocation and
limiter stand-ins. It sends forged tokens while one valid caller measures guard
latency, in 5-second scenarios. Recorded on 2026-12-13 on a 12-core
development machine under Bun 1.4.6:

- **Capacity.** About 33,000 to 40,000 forged verifications per second per
  process.
- **One forging address.** Verifier calls for forged tokens fell from 21,238/s
  to 24/s, which is the 120-unit budget over the run. Process CPU fell from 201%
  to 114% of one core. The valid caller's p50/p95/p99 went from
  1.25/3.50/5.13 ms to 0.65/1.07/2.14 ms, and it completed 4,053 requests
  instead of 1,659.
- **4,096 forging addresses, 64 concurrent attackers.** The per-address budget
  does not engage within the run and the cap is not reached. Results match the
  unbounded case: every valid request admitted, p99 3.2 to 3.5 ms.
- **4,096 forging addresses, 1,024 concurrent attackers.** The cap engages.
  Forged verifications fell from 26,799/s to 11,560/s and CPU from 232% to 150%.
  The valid caller was admitted on 56 of 226 attempts, and each refusal was a
  retryable 503.

The cap is tied to capacity and to #472. 256 verifications in flight at the
measured rate add about 7.5 ms of queueing. On a host a quarter as fast they
add about 30 ms. Both are below the Redis round trip every Bearer request
already pays for the Bearer budget (#472 recorded a 58.5 ms p50 for that hop),
so the cap only engages when the process is genuinely saturated.

The per-address budget is tied to the same capacity. 120 attempts a minute is
2 verifications a second per address, so even the full table of 10,000 tracked
addresses, each at its budget, asks for 20,000 a second, below the measured
33,000. Past 10,000 addresses the oldest budgets are forgotten and the cap is
what bounds the process. A correct client spends at most one refused token
per expiry or key rotation, far below 120. A first cap of
32 refused half the valid requests in the 64-attacker many-address run without
lowering CPU, and was rejected.

## Consequences

The per-address budget removes the single-address amplification: a forging
address gets 120 verifications a minute per process.

A flood from many addresses is bounded only by the process cap. When the cap
engages, valid callers are refused alongside forged ones, because nothing
before verification can tell them apart. That decision, and ingress-side
limits, stay with #575 and #455.

The guard now answers `429 RATE_LIMITED` before a token is read, and can answer
`503 SERVICE_OVERLOADED`. Both codes already exist. The ten organization,
membership and invitation routes that did not document `503`, although the
guard could already return `503 DATABASE_UNAVAILABLE` there, now do. This ships
as `/v1` 1.28.0 and `/v2` 2.21.0.

The numbers are a development-machine measurement, not production evidence.
They should be re-measured on the production host before the cap is tuned.
