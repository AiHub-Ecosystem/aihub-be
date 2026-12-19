# Speaking Stored-Result Reads After Production Quota Exhaustion

**Issue:** [#2187](https://github.com/AiHub-Ecosystem/aihub-be/issues/2187)

**Status:** Design approved for implementation planning

## Context

The Speaking v2 stored-result operations `speaking.v2.response-get`, `speaking.v2.part-get`, and `speaking.v2.test-get` are already catalogued with `meteringMode: 'none'`. However, graded admission currently derives monthly quota from the environment and Organization quota for every operation. The gate also looks up outstanding accepted-job reservations whenever that quota is non-null, and Redis admission can refuse the read when the monthly allowance is exhausted.

These reads must retain the normal request controls while avoiding quota checks that exist to limit model work. The accepted policy in ADR-0018 says non-model operations bypass monthly quota; ADR-0116 keeps Redis graded-control outages fail-closed.

## Decision

Use the operation catalog's existing `meteringMode` as the source of truth for quota participation. `gradedAdmissionPolicy` will set the effective quota to `null` and `quotaTracked` to `false` for `meteringMode: 'none'`, in addition to the existing Sandbox exemption.

The existing pipeline and admission gate remain in place. A null effective quota means the gate does not query outstanding reservations and passes no monthly quota to the Redis graded-admission script. The script still evaluates rate limits and any applicable retry budget; the gate still acquires concurrency. Authentication, scope checks, End-User ownership, cancellation, deadlines, and response cleanup remain on their existing paths.

Model operations retain their current quota, reservation, zero-quota Production-access, and completed Writing replay behavior. No controller bypass, new catalog field, Redis-script change, or API change is needed. The three reads remain `meteringMode: 'none'` and non-billable: `billable_requests` and quota-counter increments remain unchanged. Quota-verification metadata is omitted when no quota or reservation check applies.

## Alternatives considered

1. **Catalog-driven quota participation (selected):** Reuses existing `meteringMode` metadata and updates the shared policy where quota is derived. It avoids repeating the GET operation list and keeps rate/retry/concurrency admission intact.
2. **Special-case the three GET IDs in the gate:** Localized but duplicates catalog policy and can drift as operations change.
3. **Skip graded admission for stored-result GETs:** Smaller apparent change, but would also bypass rate limits and concurrency and is therefore unsafe.

## Verification design

- Application tests cover the three GET operations with finite, zero, and unlimited Production quotas; they assert that quota is untracked, the effective quota is null, and outstanding reservations are not queried. Existing model-operation assertions continue to prove that model work remains quota-tracked and reservation-aware.
- An isolated database-lane HTTP test sends requests through all three real Speaking v2 controller and workflow paths, the production admission gate, and `RedisGradedAdmission` running its actual Lua script. It covers exhausted monthly usage, a real queued Speaking job holding the full remaining allowance, below-quota and unlimited Production, Sandbox, and foreign-result ownership. Identity, ownership, and downstream HTTP remain controlled test boundaries; admission decisions are not mocked.
- The real-Redis path also proves that rate limiting still applies to a stored-result read. Existing tests continue to cover concurrency, suspension, fail-closed Redis errors, Writing replay, billing, and usage behavior.

The change is complete when the focused application and HTTP/Redis regressions, `bun run check:changed`, and `bun run verify` pass without weakening existing tests or changing the model-operation path.
