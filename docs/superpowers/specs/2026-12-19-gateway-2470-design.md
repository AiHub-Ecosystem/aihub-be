# Gateway #2470: Engine-Owned Concurrency Release

**Status:** User-approved design; implementation pending review.
**Source:** GitHub issue [#2470](https://github.com/AiHub-Ecosystem/aihub-be/issues/2470).

## Problem

`GradedPipelineEngine` owns the concurrency permit, but currently transfers its
release callback on the dispatch result. The `SuccessEnvelopeInterceptor` is
the only consumer and invokes that callback after request metering. A response
path that bypasses the interceptor can therefore leave the permit renewing
until reclaim.

## Constraints

- ADR-0147 assigns permit lifecycle ownership to `GradedPipelineEngine` and
  keeps foreground metering in the response boundary. Its typed completion
  signal may remain when metering must finish first.
- ADR-0212 renews a held permit while execution is active; a missing signal can
  keep it counted until reclaim.
- Normal success must continue to finalize usage evidence before permit release.
- Duplicate completion signals must release the permit and mark completion
  settled only once.
- Detached background work keeps the existing rule: response completion alone
  does not release its permit before background settlement.
- Do not attach mutable engine state to the Fastify request or change public
  response envelopes.

## Chosen design

Keep the existing typed result completion signal as the normal post-metering
notification. The engine remains the sole owner of the permit and creates one
memoized completion callback around `finishRequest`.

Add a response-completion registrar to `GradedPipelineContext`. The presentation
context binds it to the Fastify reply's `finish` event, registering the same
engine-owned callback as a fallback. The interceptor continues to invoke the
typed signal in its existing `finally` after attempting metering. If that
signal is skipped, a completed success or error response invokes the fallback.
Both paths share the memoized callback, so whichever runs first wins and later
signals are harmless.

The fallback listens for a completed response, not a premature socket close.
Releasing on an early close could precede metering still running in the
interceptor. An incomplete response without the normal completion signal
remains subject to the existing permit renewal and reclaim policy; changing
disconnect semantics is outside this issue's approved scope.

The engine registers the fallback only after dispatch and `onDispatchResult`
succeed, before returning the result. If registration fails, ownership has not
transferred and the existing `finally` path releases the permit. The response
listener is independent of `context.dispose`, which still cleans up the request
lifecycle signal.

## Failure and compatibility behavior

- A normal graded success still meters first, then invokes engine-owned release
  through the typed completion signal.
- If post-engine processing produces an HTTP error response, response metering
  remains owned by the existing exception boundary; the response `finish`
  fallback releases the permit if the normal completion signal was bypassed.
- If a consumer omits the success-envelope interceptor but sends a response,
  `finish` releases the permit. The fallback does not recreate the interceptor's
  metering or envelope behavior.
- `GradedPipelineDispatchResult<T>` and the result completion signal remain
  available, avoiding changes to Speaking's existing typed call sites.
- No issue tracker changes, new dependencies, or changes to public HTTP output.

## Verification plan

- Add an engine regression proving no release before completion, one release
  despite duplicate completion, and one settled marker.
- Add a presentation regression proving a completed response releases the
  permit when the explicit completion signal is ignored.
- Preserve existing metering order, error-response behavior, detached background
  settlement, and response-envelope tests.
- Run the focused specs, `bun run check:changed`, and `bun run verify`.
