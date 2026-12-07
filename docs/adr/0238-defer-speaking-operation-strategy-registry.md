# ADR-0238: Defer a typed operation-strategy registry for Speaking v2

- Status: Accepted — registry deferred pending a seventh operation or diverging preparation
- Date: 2026-12-07
- Related issue: [#2328](https://github.com/AiHub-Ecosystem/aihub-be/issues/2328)
- Related: [ADR-0147](0147-graded-pipeline-engine-owns-execution-lifecycle.md), [ADR-0208](0208-speaking-result-ownership-erasure-and-job-completion.md), [ADR-0237](0237-defer-per-service-dispatch-preparation-strategy.md), [#1968](https://github.com/AiHub-Ecosystem/aihub-be/issues/1968)

## Context

`SpeakingV2WorkflowEngine` routes six operations through one switch: question,
Part, and Test grading, plus the three result reads. Six typed `execute()`
overloads already correlate each operation with its request context and result
type at compile time, and with `noImplicitReturns` on, a missing switch case
fails compilation. The shared behaviors are already factored into helpers
(`owner`, `requireOwned`, `recordSuccessful`, `executePipeline`); the
per-operation methods differ only in preparation checks and success recording:

| Operation                    | Preparation beyond the pipeline                    | On success                                           |
| ---------------------------- | -------------------------------------------------- | ---------------------------------------------------- |
| Question grading             | Upload-ceiling slot for the whole dispatch         | Record response; record referenced part when present |
| Part grading                 | Ownership check of referenced responses            | Record part; record referenced test when present     |
| Test grading                 | Ownership checks of referenced responses and parts | Record test                                          |
| Response / Part / Test reads | Ownership check of the one referenced result       | Nothing                                              |

The graded pipeline lifecycle itself belongs to the gateway engine
(ADR-0147); result ownership writes and their failure behavior follow
ADR-0208. The evaluation tracked in #1968 covers asynchronous job transitions,
a different seam from this synchronous workflow.

## Evaluation

A throwaway candidate was prototyped as a mapped-type registry
(`Handler<Operation>` per operation literal) over fake ports that mirror the
real collaborators. Seven scenarios passed: question success recording
response and referenced part with ceiling and prepared releases balanced,
question preparation failure still releasing the ceiling slot, Part ownership
failure releasing the prepared input and recording nothing, Part success
recording part and referenced test, Test referenced-result checks for both
kinds, the three result reads checking exactly their own kind and recording
nothing, and a failed ownership write setting metering evidence settled
before propagating. The candidate also passed `tsc --strict`, including a
negative check: assigning the question handler to the Part slot is a compile
error (TS2322) suppressed in the prototype by `@ts-expect-error`; removing the
directive fails the type check.

The current design's matching evidence is green at evaluation time:
`speaking-v2-workflow-engine.spec.ts` and
`require-owned-speaking-results.spec.ts` (4 tests), and the HTTP-level
`speaking-v2.controller.spec.ts` (25 tests).

What the registry genuinely buys: exhaustiveness at the registry literal (a
missing operation key is a compile error) and co-location of each operation's
prepare and on-result halves in one object. What it costs: a generic handler
machinery layer, per-dispatch captured state that the current methods hold as
plain locals (the prototype had to hoist captures to keep handler literals
compact; a production version needs a per-dispatch factory), and one more
indirection on every dispatch. The compile-time correlation the registry
advertises is mostly already present: the overloads plus `noImplicitReturns`
give the same operation/result pairing and the same missing-case failure, so
the marginal type gain is the registry-literal exhaustiveness only. Adding an
operation costs about the same in both designs (new context/result types from
the catalog, one handler or method, one registration point).

## Decision

Defer adopting the typed registry. The switch is exhaustive, typed, and
helper-factored today; the six methods are thin and their differences are
already visible in one file. The registry would reorganize the same logic
behind more machinery for a marginal exhaustiveness gain.

Revisit when either trigger lands: a seventh Speaking v2 operation joins the
workflow, or per-operation preparation diverges beyond the current pattern
(different ceilings, admission, or recording rules per operation) so that the
switch arms stop reading as variations of one shape. If adopted, the bounded
follow-up is: introduce the registry in the grading application folder keeping
`GradedPipelineEnginePort`, the ownership port, and the ceiling ports
unchanged; port the seven prototype scenarios as a unit spec; keep a
`@ts-expect-error` negative pairing check in the spec; and re-run the engine
and controller specs above.

## Consequences

The workflow engine stays a typed switch with shared helpers. The accepted
cost is that a seventh operation or a diverging preparation rule will first
look like one more case and one more method; the triggers above are the
signal to extract the registry instead.
