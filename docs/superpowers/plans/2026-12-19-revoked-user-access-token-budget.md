# Revoked User Access Token Budget Implementation Plan

> **For agentic workers:** Execute inline in the current session as explicitly requested; keep the existing `main` branch and do not push.

**Goal:** Stop repeated requests with a revoked User Access JWT from repeatedly spending its account's Bearer budget after this process has authoritatively learned the token is revoked.

**Architecture:** Keep a bounded, process-local positive-only cache beside `UserAccessJwtGuard`. Check it after verified JWT/DPoP acceptance but before the Bearer spend; on a miss preserve ADR-0229's spend-before-authoritative-reads order. Cache only the positive `(issuer, jti)` verdict through `verified.validUntil`, with a 10,000-entry FIFO cap.

**Tech Stack:** NestJS guard, TypeScript, Jest-compatible Bun test runner, Markdown ADRs.

## Global Constraints

- Preserve zero authoritative reads for requests refused by the Bearer budget.
- Never cache a negative revocation verdict or account status.
- Keep Bearer and DPoP behavior covered; DPoP proof/replay checks still run before the positive-cache lookup.
- `verified.validUntil` includes the verifier's configured clock-skew allowance; no cache entry outlives that acceptance deadline.
- Run `bun run check:changed` after the edit batch and `bun run verify` once at the end.

---

### Task 1: Add the bounded positive-verdict cache

**Files:**

- Create: `src/modules/auth/web-sessions/presentation/guards/positive-user-access-token-revocation-cache.ts`
- Create: `src/modules/auth/web-sessions/presentation/guards/positive-user-access-token-revocation-cache.spec.ts`

**Interface:**

- `has({ issuer, jti, now }): boolean` returns true only for a remembered positive verdict whose `validUntil` is later than `now`.
- `remember({ issuer, jti, validUntil, now }): void` stores only an unexpired positive verdict.
- Keep at most 10,000 entries; when full, remove the oldest inserted entry before storing a new one. Expired entries are misses and are removed when observed; untouched expired entries remain memory-bounded and are evicted FIFO.

- [x] Write tests that prove expiry is a miss, the expired key is removed when observed, and inserting the 10,001st live verdict evicts the oldest while retaining the newest.
- [x] Run `bun run test -- ./src/modules/auth/web-sessions/presentation/guards/positive-user-access-token-revocation-cache.spec.ts` and confirm the new tests fail before implementation.
- [x] Implement the cache with a `Map`, a tuple-safe `(issuer, jti)` key, lazy expiry removal, and FIFO eviction without scanning the whole cache on writes.
- [x] Re-run the focused cache spec and confirm it passes.

### Task 2: Use positive cache hits before Bearer budget spend

**Files:**

- Modify: `src/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard.ts`
- Modify: `src/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard.spec.ts`
- Modify: `src/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard.dpop.spec.ts`
- Modify: `src/openapi/openapi.controller.spec.ts`
- Modify: `test/support/openapi/openapi.controller.spec-support.ts`

- [x] Add a guard regression: first revoked-token request returns `401`, spends one unit and reads revocation once; repeated requests return `401` without more Bearer spends or revocation reads; a valid sibling token can use the remaining allowance.
- [x] Add DPoP coverage that still verifies each proof, refuses remembered-revoked tokens before Bearer spend, and leaves over-budget cache misses with zero authoritative reads.
- [x] Run the focused guard and DPoP specs and confirm the new behavior fails before implementation.
- [x] Integrate the cache after token/proof acceptance and before `enforceAuthRateLimitsWithRejectionMetric`; store only after `isRevoked` returns true, using `verified.validUntil`.
- [x] Re-run the focused specs and confirm they pass.

### Task 3: Reconcile the accepted auth decisions and glossary

**Files:**

- Modify: `docs/adr/0206-bearer-request-rate-limit-fails-open.md`
- Modify: `docs/adr/0150-revoke-individual-user-access-jwts.md`
- Modify: `docs/adr/0152-evaluate-in-process-bloom-filter-revocation-cache.md`
- Modify: `docs/adr/0229-spend-bearer-budget-before-authoritative-reads.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/business-invariants.md`
- Modify: `GLOSSARY.md`
- Modify: `CONTEXT.md`
- Modify: `docs/superpowers/specs/2026-09-07-aihub/14-degraded-mode-matrix.md`
- Modify: `docs/operations/sender-constrained-user-access-token-evaluation.md`

- [x] Amend ADR-0229's consequences to record the one-unit first observation, positive-only process cache, 10,000-entry FIFO cap, eviction behavior, `validUntil`, and preserved zero-read refusals. The original decision and consequence remain intact above the dated #2298 amendment.
- [x] Reconcile ADR-0150/ADR-0206's direct-read/spend language; keep negative revocation results and account status uncached as required by #1954 and #1617; keep ADR-0152's Bloom-filter miss untrusted.
- [x] Update glossary, context, business-invariant status, and ADR index so they describe the implemented behavior rather than the old repeated-drain consequence.
- [x] Run `bun run check:changed` after the implementation batch. Common gates/build/format/Knip/lint and focused Jest passed (59/59); the 120-file related run had three close-account failures (1518/1521), while that suite passed separately (11/11).
- [ ] After the final amendment, run `bun run check:changed`, then `bun run verify` once at the end; review the final diff and report exact results without pushing.
