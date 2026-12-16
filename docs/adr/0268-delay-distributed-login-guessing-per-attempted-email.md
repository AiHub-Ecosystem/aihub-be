# ADR-0268: Delay distributed login guessing per attempted email

- Status: Accepted
- Date: 2026-12-16
- Related issue: [#1097](https://github.com/AiHub-Ecosystem/aihub-be/issues/1097)
- Amends: [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md) for the distributed-guessing trade-off; [ADR-0203](0203-authentication-caller-budgets-group-ipv6-prefixes.md) for the deferral of the per-account decision to #1097
- Related: [ADR-0022](0022-aihub-local-user-authentication.md), [ADR-0081](0081-aihub-owned-customer-web-web-sessions.md), [ADR-0086](0086-trust-single-nginx-hop-for-caller-ips.md), [ADR-0206](0206-bearer-request-rate-limit-fails-open.md), [#615](https://github.com/AiHub-Ecosystem/aihub-be/issues/615), [#667](https://github.com/AiHub-Ecosystem/aihub-be/issues/667), [#1075](https://github.com/AiHub-Ecosystem/aihub-be/issues/1075), [#1082](https://github.com/AiHub-Ecosystem/aihub-be/issues/1082), [#322](https://github.com/AiHub-Ecosystem/aihub-be/issues/322)
- Implementation: filed as [#2457](https://github.com/AiHub-Ecosystem/aihub-be/issues/2457); not implemented by this record. Production behavior remains unverified until that slice is deployed and observed.

## Context

The login failure budgets are keyed by caller address: `login_ip` allows 20 failed proofs per caller per five minutes, and `login_email` allows five failed proofs per caller-and-address pair per 15 minutes (ADR-0096, ADR-0203). An attacker holding N caller addresses therefore gets 5N attempts per 15 minutes against one account. For an account with a TOTP factor the second factor absorbs a guessed password; for an account without one, password guessing is bounded only by the size of the address pool the attacker can hold and by the per-address Argon2 prefix ceiling added by ADR-0203's 2026-12-04 amendment. Issue #1097, found in a code audit of the token paths, asked for a bound across all source addresses.

ADR-0096 deliberately added no counter keyed by account alone: "An account-wide counter would let a stranger keep the owner locked out, the harm this ADR exists to remove." It named the evidence and options for reopening: an account taken over by password guessing, or a customer requiring a stronger bound; then either requiring a second factor for Organization owners (#667) or "an escalating delay per account that does not refuse the owner's own correct attempt." ADR-0203 kept the per-account decision in #1097 and added no such counter. No takeover incident is recorded; the audit finding is that the residual guessing capacity against non-TOTP accounts is structural, not an observed compromise.

The harm ADR-0096 removed is real and was recognized again for API keys in #660: a valid credential refused because of a shared or attacker-filled budget is a defect, not a necessary cost. Any reopening must therefore not recreate a stranger-controlled refusal of a correct proof. ADR-0022 adds that login is rate-limited without permanent account lockout.

## Decision

**Attempted-email login budget.** Add one dimension, `login_account`, keyed by the normalized email presented at login and counted across all caller addresses. The limiter hashes the key as it does for the existing dimensions. Unknown addresses consume the same budget as known ones: the counter is over attempted addresses, not over accounts resolved from the database, so its state reveals nothing about account existence (#322, ADR-0096's indistinguishability rule). The glossary term is **Attempted-email login budget** in `CONTEXT.md`.

**Counting triggers.** The dimension is consumed only by an incorrect password or second-factor proof, through the existing central helpers (`checkLoginLimits` before verification, `consumeLoginFailureLimits` on failure via `rejectCredentials`) in `authenticateCredentials` and its existing callers: local login, Customer Web BFF Web Session login, MFA reauthentication, password change, and the MFA-management routes that already use these helpers. Successful authentication and a login that has not yet supplied its second factor spend nothing and reset nothing. Failed TOTP at login counts through the existing session-admission failure path into `rejectCredentials`; no second gate is added before the TOTP proof, and the unreadable-TOTP-seed 503 path still spends no budget.

**Delay, never refusal.** The budget is a fixed one-hour window per attempted email. While the recorded failure count in the window is below 20, attempts proceed as today. At a count of 20 or more, the attempt is delayed before credential lookup and proof verification by `(count - 19) x 1s` with ±20% jitter, clamped hard at 30s after jitter. A correct proof then succeeds; an incorrect proof returns the existing generic credential failure after the delay. This dimension never returns `429 RATE_LIMITED`. There is no reset on success: the fixed window expiry is the only reset, and the recovery path for a legitimate user caught in the delay zone is that their correct attempt still completes after the delay, without depending on the attacker stopping.

**Precedence.** Exhaustion of `login_ip`, `login_email`, or `auth_argon2_prefix` keeps its existing behavior and wins: the attempt is refused immediately with `429 RATE_LIMITED` and no delay sleep. The delay applies only when no hard refusal is active.

**Redis outage.** The dimension uses the same bounded per-process fallback as the existing login budgets (ADR-0096, ADR-0203, ADR-0006): during a Redis outage the threshold and delay are best-effort per process, the `auth_rate_limit` Redis-unavailable signal fires, and the deployment-wide bound is not guaranteed. Shared enforcement resumes when Redis recovers. No fail-closed login admission is added.

**Observability and notification.** A new counter increments once per delayed attempt, with no email or address label, and no email value is logged. The account holder is not notified by this slice; whether entering the delay zone notifies the holder is deferred to the security-notification decision in #615. The existing `login_failed` security event is unchanged.

**Interaction with later signals.** Sign-in risk signals (#1075) and any human challenge (#1082) may only add step-up or delay on top of this dimension. They must never reduce the delay computed here or exempt an attempted email from it. Relaxation decisions for the per-address dimensions are outside this record and do not weaken this one.

**Customer Web BFF timeout prerequisite.** The BFF calls `POST /v1/auth/web-sessions` through `postAihubWebSession` in `AiHub-Frontend/lib/auth-session.ts`, which hard-codes `AbortSignal.timeout(8_000)`. A backend delay approaching the 30s cap would be aborted by that timeout and surfaced to the user as "unavailable", recreating a refusal on the BFF path. Before the backend delay beyond 8s is enabled, the AiHub-Frontend change must parameterize that timeout so the password-login creation call allows 40s (exchange, verification, and logout keep 8s), landing before or independently of the backend change, and the browser-to-BFF proxy timeout in the Customer Web deployment must be verified above 40s. The AIHUB-side nginx edge for `/v1/auth/` allows 75s (`ops/nginx/aihub-api.conf`), and Fastify's server timeouts are far larger, so the BFF timeout is the binding constraint. The companion repository is outside this record's implementation slice (#2457 records it as prerequisite evidence).

## Considered options

- **Hard per-account 429** (the shape #1097 first sketched): rejected. It reintroduces the stranger-lockout harm ADR-0096 exists to remove — a distributed attacker can keep a victim refused indefinitely by refilling the window — and the #660 precedent treats refusal of a valid credential over an attacker-filled budget as a defect. A high threshold only slows the refilling.
- **No per-account dimension**, relying on #667 (require a second factor for Organization owners) and #1082 (human challenge): rejected. Both decisions are still open, and neither covers the ordinary non-TOTP account #1097 identified. ADR-0096 anticipated this reopening and named escalating delay as an option.
- **Keying by the resolved account**: rejected. Unknown addresses would not consume budget, so refusal and timing behavior would differ between existing and non-existing accounts, reopening an enumeration oracle (#322).
- **Resetting the count on successful proof**: rejected. A correct password followed by a wrong TOTP would reset the budget on every cycle, so second-factor guessing would never enter the delay zone, defeating the requirement that failed TOTP attempts count toward the same budget. Resetting only on complete login would need a new limiter-port operation and per-route hooks; the delay-without-refusal design does not need it, because a correct attempt completes anyway.
- **Splitting the cap by path** (30s direct, ~5s via the BFF): rejected in favor of raising the BFF login timeout once. One curve on the shared seam is simpler to test and reason about than two.
- **Notifying the holder when the zone is entered**: rejected for this slice. #615 has not built its security-event catalog, and an attacker-triggerable notification is a spam vector; internal counting is sufficient until #615 decides.

## Consequences

A legitimate user whose attempted email is in the delay zone because of an attacker's failures waits up to 30s per attempt until the window expires, but a correct proof always completes; access is degraded, never refused by this dimension. Sequential guessing inside the zone is slowed to roughly two attempts per minute at the cap, in addition to the existing Argon2 cost and per-address budgets.

This is a soft bound, stated plainly: the delay is per request and does not serialize concurrent attempts, so a parallel attacker is slowed by latency and hash cost, not stopped by a count. The non-consuming pre-verification check is a snapshot (ADR-0096), so concurrent attempts admitted before failures are recorded can overshoot the threshold. Pacing below 20 failures per hour stays outside the zone entirely. Fixed windows also allow a burst at a window boundary, as with the existing dimensions. These residuals are accepted; #1082 covers the distributed-flood residual, as it does for the Argon2 prefix ceiling.

Holding a login request open for up to 30s ties a connection for that duration. The existing hard budgets and Argon2 queue bounds still apply around it, and hard refusal takes precedence so a delayed sleep is never spent on an attempt that will be refused anyway.

## Acceptance boundaries

- The dimension counts only incorrect proofs, per normalized attempted email, across all caller addresses, including unknown addresses; tests prove unknown-address parity and that success and MFA-pending spend nothing and reset nothing.
- At counts 20 and above the pre-verification delay follows the recorded curve with the 30s hard clamp after jitter; a correct proof succeeds after the delay and an incorrect proof returns the generic credential failure. The dimension never returns 429, and no sleep precedes a hard-refusal 429 from another dimension.
- Failed TOTP at login counts toward the dimension; the unreadable-seed 503 path spends nothing.
- Redis outage behavior (per-process fallback, `auth_rate_limit` signal, no deployment-wide guarantee) is explicit and tested.
- The delayed-attempt counter increments per delayed attempt and carries no email or address label; no holder notification is sent by this slice.
- The AiHub-Frontend prerequisite is evidenced before the backend delay beyond 8s is enabled: the 40s password-login timeout has landed there and the browser-to-BFF timeout above 40s is verified and recorded on #2457.
- `bun run check:changed` and `bun run verify` pass before the implementation slice merges. Production behavior remains unverified until #2457 is deployed and observed.
