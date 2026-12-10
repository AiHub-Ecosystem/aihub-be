# JWKS Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This session executes inline, as the owner requested.

**Goal:** Implement issue #503 without deploying it or touching live configuration.

**Architecture:** Retain the shared domain parser and URL predicate. Keep source-fetch coalescing, but coalesce assertion resolution through completed, fenced publication rather than exposing a raw fetch promise. Carry the original fetch deadlines through cache publication and enforce generation plus owner identity atomically in Redis.

**Tech Stack:** TypeScript, existing Bun/Jest lanes, existing Redis client and Lua evaluation.

## Global Constraints

- HTTPS port 443 only; maximum 16 keys; independent 64 KiB remote limit.
- Fresh <=15 minutes; total usable lifetime <=24 hours from source-fetch completion, never renewed by cache I/O.
- No new endpoint, lifecycle status, dependency, or production action.
- Preserve duplicate-kid selection, RSA-strength and key-import behavior; their issues remain separate.
- Release hold until inventory, repair authorization and compatibility decision; no deployment is authorized.
- Operator inline replacement retains signed mode. Disable/release enables Declared User IDs and is not containment.

---

### Task 1: Boundary checks

**Files:** Identity configuration domain parser/spec, shared preparation/spec, row mapper/spec, JWKS remote-fetch/provider specs, assertion verifier/spec.

**Interfaces:** Keep `isSafeJwksUrl` and `parsePublicJsonWebKeySet`; reject the whole document rather than truncate.

- [ ] Test port 443/8443 and 16/17 keys, including no DNS/fetch for unsafe ports.
- [ ] Verify a 17-key provider result cannot reach crypto; retain the existing exactly-one-match selection semantics.
- [ ] Validate once per selection rather than parse every candidate repeatedly.
- [ ] Run each focused spec using `bun run test -- ./<spec>`; run `bun run type-check`.

### Task 2: Publication and elapsed deadlines

**Files:** JWKS cache port, Redis JWKS store/facade/specs, fetch-flight and provider/specs, existing in-memory cache fakes.

**Interfaces:** `setJwks` reports whether publication was accepted. A publication carries its owner token and original local deadlines. Serving callers join the full resolution promise, not only its network portion.

- [ ] Add a deterministic two-store lease-expiry test and a waiting-caller test. Old output must not replace shared or local keys, or reach the waiting verifier.
- [ ] Add late-generation and Redis-failure tests; an observed invalidation rejects earlier publication, even after local-state eviction.
- [ ] Add delayed-write/backward-clock tests. Carry one fetch timestamp/deadline; atomically publish with an absolute shared expiry, not a newly calculated relative TTL.
- [ ] Preserve bounded local fallback for freshly fetched keys during cache outages without accepting an expired or locally superseded owner.
- [ ] Preserve capacity, cooldown and validation coalescing behavior; run focused cache/provider specs and type-check.

### Task 3: Emergency proof and documentation

**Files:** Existing operator/save verification specs; integration guide; incident runbook; glossary; new uniquely numbered ADR and ADR index.

- [ ] Cover inline replacement without IdP access, unchanged safe retry after purge failure, version/precondition and audit semantics at existing seams. Run database specs if engine behavior is changed or needed for proof; schema absence alone does not waive engine verification.
- [ ] Record read-only inventory and separately authorized repair before bounds enforcement, current/rollback-reader behavior, and mixed-writer drain before the fencing guarantee is claimed.
- [ ] Document original timing, clock assumptions, no instant cancellation, suspension's broader effect and bounded cached surfaces. Do not claim a live rehearsal.
- [ ] Choose the ADR identifier from current worktree records, not a previously assumed free number.

### Task 4: Verify and review

- [ ] Run `bun run check:changed` after edit batches; repair real regressions without weakening gates.
- [ ] Run `bun run verify:summary` once the final changes are ready; report any unavailable database lane honestly.
- [ ] Commit only this branch's changes with Conventional Commits and the required co-author trailer; do not push.
- [ ] Invoke `code-review` against base `135457f18b1b4b22d8697839e45a63ab9d0d7e12`; fix verified findings and commit follow-up changes.
