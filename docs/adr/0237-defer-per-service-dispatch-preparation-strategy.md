# ADR-0237: Defer per-service dispatch preparation strategies

- Status: Accepted — strategy deferred pending a second service-specific case
- Date: 2026-12-07
- Related issue: [#2327](https://github.com/AiHub-Ecosystem/aihub-be/issues/2327)
- Related: [ADR-0009](0009-pure-downstream-adapters.md), [ADR-0202](0202-writing-practice-sessions.md), [ADR-0215](0215-sandbox-writing-practice-session-upstream-assignment.md), [#1582](https://github.com/AiHub-Ecosystem/aihub-be/issues/1582), [#2328](https://github.com/AiHub-Ecosystem/aihub-be/issues/2328)

## Context

`HttpOperationTransport.prepare()` selects the operation adapter, then its
`send()` closure handles one service-specific case inline: Sandbox Writing
practice sessions (ADR-0202, as updated by ADR-0215). The decisions and their
owners today:

| Decision                                                                                        | Owner today                                                                   |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Operation adapter and request descriptor                                                        | Transport registry; pure adapters (ADR-0009)                                  |
| Sandbox-practice predicate (operation + environment)                                            | Transport `prepare()` local                                                   |
| Upstream assignment resolution (persisted winner, allowlist, pause predicate)                   | `WritingPracticeRoutingPort.resolve` (`postgres-writing-practice-routing.ts`) |
| Token issuer selection (preview vs standard) and target switch to `ai-writing-practice-preview` | Transport `send()`                                                            |
| Dev-attempt admission (pause rechecked per attempt) and settlement                              | Routing port `admitDevAttempt` / `finishDevAttempt`, driven from transport    |
| Deadline clock reset at first real send for practice dispatches                                 | Transport `send()` local                                                      |
| Pre-send classification of practice failures before dispatch                                    | Transport catch (`markNotDispatched`)                                         |

The concrete provider variation behind these branches is exactly one case:
Sandbox practice sessions pin to a persisted Dev or Production upstream,
mint with a preview credential on Dev, and obey an operator pause per attempt.
Ordinary Writing and Speaking dispatches share the standard path.

## Evaluation

A throwaway candidate was prototyped against fake ports mirroring
`WritingPracticeRoutingPort` (strategy interface with `prepare()` returning a
plan carrying `beforeSend`/`finish` hooks, plus a standard preparation). Eight
scenarios ran green: Dev practice dispatch, ordinary Writing dispatch with routing
untouched, paused-Dev existing session (restart-required before send), paused-Dev
new session (Production fallback), concurrent first requests sharing one
assignment, assignment-lookup failure classified not-dispatched, transport
timeout passthrough with the dev attempt still settled, and missing preview
issuer classified unavailable after admission. The current design's matching
evidence is the existing HTTP-level suite
(`writing-practice-preview.http.spec.ts`, `writing-practice-preview.spec.ts`:
8 tests passing at evaluation time) plus the graded-request chain specs for
replay and admission semantics; per ADR-0215 the completed-replay and
restart-required behaviors sit outside the preparation seam either way.

One design fact surfaced while prototyping: assignment resolution fails inside
`prepare()`, before any plan object exists, so the not-dispatched classification
must live on the strategy itself, not on the returned plan. The admitted-attempt
ordering (`onAttemptAdmitted` before `admitDevAttempt`) also has to be carried
explicitly by a plan hook; both are satisfiable, neither is free.

Branching and wiring, counted: today the practice case is five inline touch
points in one transport class plus two private methods, fed by one optional
constructor bundle. The candidate removes those touch points but adds a
strategy interface, a selection registry, two preparation classes, and
composition-root wiring in `gateway.module.ts` — for the same ports and the
same behavior. No conflict with ADR-0009 (adapters stay pure; the dispatcher
keeps hosts, tokens, deadlines, and error translation) or ADR-0215 (the
routing port and its persisted assignment are untouched).

## Decision

Defer adopting a per-service dispatch preparation strategy. There is one
consumer today, the inline branching is localized in a single transport class,
and it is already covered at HTTP level; the strategy would trade that
locality for an interface, a registry, and wiring with no behavioral gain.

Revisit when either trigger lands: a second service needs its own dispatch
preparation (for example a Speaking strategy under #2328), or the practice
branches in `HttpOperationTransport` need a third touch point. If adopted,
the bounded follow-up is: extract the Writing practice preparation behind the
prototyped interface, select strategies in the composition root, port the
eight prototype scenarios as a unit spec beside the existing HTTP specs, and
keep the routing port and adapters unchanged.

## Consequences

Practice-specific agreed behavior (assignment persistence, pause refusal,
restart-required, replay availability) remains implemented and tested exactly
where it is today. The cost accepted here is continued growth pressure on
`HttpOperationTransport.prepare()`/`send()` if a second service case appears
inline first; the trigger above is the signal to extract instead.
