# ADR-0280: Full AI Service slots refuse only the excess, and process pressure protects AIHUB

- Status: Accepted; implementation pending (#2567)
- Date: 2026-12-25
- Approval: The AIHUB owner accepted this record on 2026-12-25, including the order
  in decision 7. Each release still needs its own approval.
- Related issue: [#2567](https://github.com/AiHub-Ecosystem/aihub-be/issues/2567)
- Amends: [ADR-0173](0173-gateway-prioritized-load-shedding.md) by removing the
  AI Service saturation trigger, the shared level and its alert
- Amends: [ADR-0279](0279-shed-grading-only-when-the-fair-share-cannot-serve.md)
  for decisions 1 and 4; its equal shares and refusal codes stay
- Related: [ADR-0218](0218-ai-service-dispatch-fair-share.md),
  [ADR-0227](0227-coordinate-adaptive-dispatch-and-fair-share.md),
  [ADR-0255](0255-shared-capacity-across-organizations.md) section 7,
  [#2423](https://github.com/AiHub-Ecosystem/aihub-be/issues/2423),
  [#2424](https://github.com/AiHub-Ecosystem/aihub-be/issues/2424)

## Context

When demand passes what the AI Services can serve, AIHUB serves far less than it
could. Mixed grading completes 15.2 requests per second when 16 are offered, and
3.0 to 3.6 when 32 are offered.

The cause is shedding. One request that waits 2 s without getting a slot makes
AIHUB refuse every grading request, on every AI Service, until the slots stay
below 75% use for 20 s (ADR-0279). The slots then sit mostly empty while callers
are refused. Writing being full also refuses Speaking, which has room.

Production has not shed in the 14 days to 2026-12-25. It does not take much
traffic to start, though: a Writing grading holds a slot for about 40 s and an
origin has about 10 slots, so a few classes that submit together are enough.

Since ADR-0279 the fair-share queue already bounds the excess without shedding.
An Organization gets an equal share, at most 10 waiters per origin, and 2 s per
wait. Shedding repeats that work and does it for everyone at once.

Shedding does have one useful side effect. It refuses before authentication, so
it keeps CPU and PostgreSQL free for sign-in when AIHUB itself runs out of CPU.
The process-pressure refusal was built for that (ADR-0255 section 7, #2456) but
is switched off, because its thresholds were not measured until #2423.

## Decision

1. **Full AI Service slots no longer start shedding.** The fair-share queue
   refuses the requests that do not fit, and the others keep running. The
   saturation governor, its Redis level, its hook, its metrics and
   `AIHUBSheddingSustained` are removed.
2. **Process pressure protects AIHUB itself.** While the event-loop delay is
   high, AIHUB refuses `best-effort` routes in `onRequest`. In Production it
   starts at 200 ms and ends after 20 s below 120 ms. The heap signal stays off.
3. **Sandbox keeps process pressure off** until it has its own threshold. Its
   delay already exceeds 200 ms in about one sample in a thousand under normal
   use.
4. **The route tiers stay.** `best-effort`, `standard` and `critical` keep their
   meaning. Only process pressure uses them now.
5. **Customers see the same codes for a clearer reason.** Over its share:
   `429 CONCURRENCY_LIMIT`. AI Service full: `503 AI_SERVICE_UNAVAILABLE`. AIHUB
   itself overloaded: `503 SERVICE_OVERLOADED`. All three stay retryable and
   unbilled.
6. **An alert still reports sustained overload.** It fires when one process
   refuses more than 20% of its `best-effort` requests for 10 minutes, for any
   of these three reasons.
7. **Production is measured first, then both changes ship together.** Production
   reports its longest event-loop stall for at least 7 days without refusing
   anything (#2576). If the thresholds hold, one release enables process
   pressure and removes shedding. Removing shedding without process pressure
   makes sign-in worse.

## Evidence

All runs use the capacity benchmark on GitHub-hosted runners: 1 CPU for AIHUB
and an AI Service stub. The trial builds are not for merge. They compare
relative behavior and are not Production limits.

Grading served per second, mean over runners, with a stub that answers in 2 s:

| Offered load                       | Today (5 runners) | Decision 1 only (4) | Decisions 1 and 2 (3) |
| ---------------------------------- | ----------------: | ------------------: | --------------------: |
| Mixed grading, 32 per second       |               2.9 |                19.5 |                  19.5 |
| Mixed grading, 64 per second       |               3.8 |                19.1 |                  19.2 |
| Mixed grading, 96 per second       |               2.8 |                18.4 |                  18.7 |
| Grading and sign-in, 32 per second |               4.7 |                18.8 |                  18.8 |
| Grading and sign-in, 64 per second |               4.9 |                16.1 |                   6.1 |

Sign-in accepted in the two last rows:

| Offered load                       | Today | Decision 1 only | Decisions 1 and 2 |
| ---------------------------------- | ----: | --------------: | ----------------: |
| Grading and sign-in, 32 per second |  100% |            100% |              100% |
| Grading and sign-in, 64 per second |   80% |             41% |               78% |

At 64 per second with sign-in, AIHUB's CPU is at its limit in every arm. That is
where decision 2 matters. Sign-in varied widely between runners: 55% to 98%
today, 73% to 88% with both decisions. The difference between 80% and 78% is
inside that spread.

With a stub that answers in 16 s, closer to real grading, one runner per arm:

| Offered load                 | Served today | Served with decision 1 |
| ---------------------------- | -----------: | ---------------------: |
| Mixed grading, 3 per second  |   192 of 572 |             442 of 574 |
| Writing Task 1, 1 per second |    34 of 151 |             136 of 150 |
| Writing Task 1, 2 per second |    27 of 149 |             100 of 142 |

Runs: today
[51714030920](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51714030920),
[51716145756](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51716145756)
and
[51760414603](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51760414603);
decision 1
[51761359239](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51761359239)
and
[51769881552](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51769881552);
both decisions
[51769874913](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51769874913);
16 s stub
[51761176652](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51761176652)
and
[51761353847](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51761353847).

The 200 ms and 120 ms thresholds come from the
[pressure profile](https://github.com/AiHub-Ecosystem/aihub-be/issues/2423#issuecomment-8052962431).
Production's highest event-loop delay in 14 days was 135 ms, but that does not show
that 200 ms is safe. The gauge is a p99 over a 30 s scrape, while the refusal
judges every second, where one stall of 200 ms is enough to refuse grading for at
least 20 s. One 300 ms stall in 5 s read 315 ms in the refusal's sample and 38 ms
in the p99. Decision 7 measures the longest stall first.

### Isolation between Organizations

[Run 51771795593](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51771795593)
measured both decisions on three runners. The "today" column is the run that
ADR-0279 records. Each cell is the normal Organization's accepted share, then
its p95 compared with having AIHUB to itself.

| Arm               | Today           | Decisions 1 and 2 |
| ----------------- | --------------- | ----------------- |
| `same_operation`  | 1; 1.00 to 1.02 | 1; 1.00 to 1.03   |
| `tenant_slow`     | 1; 1.00 to 1.18 | 1; 1.00 to 1.14   |
| `aggregation_max` | 1; 1.02 to 1.05 | 1; 1.02 to 1.04   |
| `jwks_max`        | 1; 1.01 to 1.03 | 1; 1.00 to 1.01   |
| `assertion_abuse` | 1; 1.00 to 1.01 | 1; 1.00 to 1.03   |
| `login_storm`     | 1; 1.05 to 1.09 | 1; 1.06 to 1.09   |
| `provider_slow`   | 0.03 to 0.09    | 0.05 to 0.18      |

Organizations stay isolated without shedding. All four required arms are inside
the bounds of ADR-0279, and AIHUB refused no request for process pressure.
`login_storm` stays above the 1.05 tolerance as it does today, and a provider
that is slow for everyone is still #1884.

## Considered options

- **Remove shedding without process pressure.** Rejected: sign-in acceptance
  falls from 80% to 41% when AIHUB runs out of CPU.
- **Shed only the AI Service that is full.** Rejected: Speaking would keep
  working while Writing is full, but Writing would still collapse. In a
  simulation of seven small Organizations it served no more Writing than today.
- **Recover sooner, or shed a fraction.** Rejected: slots still sit empty while
  callers are refused, and both add a number to tune.
- **Let requests wait longer than 2 s for a slot.** Not decided here. The same
  simulation served 230 of 315 Writing requests with a 20 s wait against 207
  with 2 s and 138 today. It holds more open requests, so it needs its own
  measurement, and it can be added later without undoing this decision.
- **Keep the current behavior.** Rejected: above 16 requests per second it serves
  at most a fifth of the grading that the AI Services could.

## Consequences

- Overload costs only the requests that do not fit. An AI Service that is full
  no longer affects the other one.
- AIHUB has less code: no saturation governor, shared Redis level or
  degraded-mode rule for that level.
- More refused requests reach authentication, the rate window and the queue.
  Each one now counts toward its Organization's requests per minute. A shed
  request did not.
- At extreme load CPU and PostgreSQL work rise. At 96 per second AIHUB reached
  67% to 96% of its CPU limit with both decisions, against 70% to 81% today.
  Requests waited for a PostgreSQL connection on two of three runners, against
  two of five today, and none was refused for it.
- Process pressure is decided per process. With several instances, one can
  refuse while another accepts, which is correct because the pressure is local.
- Sandbox has no whole-process refusal until its threshold is measured. The
  fair-share queue and the connection limits still apply.
- **This adds no AI Service capacity.** A class of 30 that submits together still
  gets about 10 Writing gradings at once, and the others must retry.

## Required evidence before #2567 closes

The limits below were written after the trial runs and before the final build is
measured. Each is judged on three runners.

- Mixed grading at 32, 64 and 96 per second serves at least 15 per second on
  every runner, which is what AIHUB serves today at 16 per second.
- Sign-in is accepted at 100% at 32 per second with grading, and at 75% or more
  on average at 64.
- The `isolation` profile keeps an accepted share of 1 in `same_operation`,
  `tenant_slow`, `aggregation_max` and `jwks_max`, inside the p95 bounds of
  ADR-0279.
- `aihub_event_loop_lag_max_seconds` has covered at least 7 days in Production,
  and no scrape under normal load reached the enter threshold. If one did, the
  threshold is measured again before the release.
- The integration guide, the observability runbook, the degraded-mode matrix and
  the alert rules describe the new behavior.
- `docs/operations/capacity-baseline.md` is measured again (#2423).
