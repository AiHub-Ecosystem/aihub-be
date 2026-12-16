# ADR-0203: Group IPv6 addresses for authentication caller budgets

- Status: Accepted; the per-account decision deferred to #1097 is resolved by [ADR-0268](0268-delay-distributed-login-guessing-per-attempted-email.md)
- Date: 2026-11-29
- Related issue: [#2069](https://github.com/AiHub-Ecosystem/aihub-be/issues/2069)
- Amends: [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md) for authentication caller IP dimensions
- Related: [ADR-0086](0086-trust-single-nginx-hop-for-caller-ips.md), [#1097](https://github.com/AiHub-Ecosystem/aihub-be/issues/1097), [#622](https://github.com/AiHub-Ecosystem/aihub-be/issues/622)
- Implementation: Auth key builders use the shared `authCallerGroup` policy; BFF owner confirmation and production evidence remain outstanding under #2069.

## Context

Auth currently builds caller rate-limit keys from the full supplied IP string.
An IPv6 caller can change the host part of an address within one prefix and
receive another budget. The same problem affects keys containing both an IP
and an email address. ADR-0096 establishes the caller-and-address budget but
does not define how IPv6 addresses form an Authentication caller group.

## Agreed design

- Use the IPv6 /64 prefix as the Authentication caller group. Keep IPv4 at
  whole-address granularity. An IPv4-mapped IPv6 address has the same rate-limit
  key as its corresponding plain IPv4 address.
- Produce a canonical lowercase, compressed IPv6 representation with the host
  bits cleared for /64 grouping. Equivalent expanded and compressed forms have
  the same key. Remove a zone identifier from a valid scoped address when
  constructing its rate-limit key; zone identifiers never distinguish caller
  groups. Recognize both dotted and hexadecimal IPv4-mapped forms and map them
  to the corresponding dotted IPv4 address.
- Leave values that are not valid IP addresses unchanged as opaque keys,
  including the existing `unknown` fallback. This does not admit malformed
  BFF-forwarded addresses: the existing transport validation and error behavior
  remain authoritative. Preserving an opaque internal value does not authorize
  using unvalidated client input as a caller identity.
- Apply one shared normalization rule to every Auth key with an IP dimension:
  `register_ip`, `resend_ip`, `forgot_ip`, `verify_ip`, `login_ip`, `reset_ip`,
  `refresh_ip`, `web_session_exchange_ip`, and the IP components of `login_email`
  and `auth_email_request`. MFA and password-change paths use the shared login
  dimensions. Token-only, recipient-email-only, user and Organization dimensions
  are outside this normalization rule.
- Normalize when building rate-limit keys. Preserve the selected caller IP for
  uses outside rate limiting, including the meaning of `credentialIp` and the
  validated BFF-forwarded address. This decision does not change forwarding
  trust or authorize trusting an unverified header.
- Keep the existing thresholds, windows and counting triggers. Different users
  sharing one /64 share the corresponding IP budget and, for the same email,
  the caller-and-address budget. This deliberately accepts collateral refusal
  within that caller group. For example, the shared login IP budget is still
  20 failures per five minutes, and the caller-and-email login budget is still
  five failures per 15 minutes. Successful authentication does not consume or
  reset a failed-proof budget.
- Do not add an account-wide counter in #2069. The per-account decision remains
  in #1097. Grouping one /64 prevents host-address rotation within that prefix
  from creating fresh budgets; it does not bound guessing across multiple /64
  prefixes or guarantee an allowance to each person sharing one prefix.
- Implementation can proceed independently of confirming Customer Web BFF
  IPv6 reachability. Record the Customer Web owner's confirmation on #2069.
  If the BFF does not accept IPv6 clients, record the defect as latent and fix
  it before IPv6 support is enabled. The issue remains open until that owner
  confirmation is recorded, along with the implementation and production
  evidence required by the repository's issue-closure policy. Neither the
  AIHUB nginx configuration nor the documents inspected establishes the BFF's
  deployed behavior.

## Redis outage

Retain ADR-0096's bounded, best-effort per-process fallback. Both the
non-consuming check and failure consumption use the same normalized key for
Redis and for the fallback. Continue recording Redis failures through the
existing `auth_rate_limit` Redis-unavailable signal. When Redis recovers, use
the shared Redis counters under the existing recovery behavior.

During an outage, each process has its own allowance; a deployment-wide limit
is not guaranteed. Prefix grouping does not remove that limit of the fallback.
The durable authentication email ceiling remains independent of these caller
budgets. This decision adds neither fail-closed Auth admission nor a new
counter-reconciliation protocol.

## Rollout and rollback

Use the existing blue-green rollout. Old in-flight Auth requests can complete
under the old key scheme while the new slot serves requests under the new one.
Accept separate budgets during that drain period. Confirm the fix as fully
effective only after all Auth traffic in the relevant deployment is served by
the new version and the old traffic-serving slots have drained.

The current `scripts/ci/deploy/deploy-target-guard.cjs` verifies deployment
targets and ancestry, not Auth key semantics. The host helper at
`scripts/ops/blue-green/blue-green-host.sh` switches a candidate into traffic
before draining the old slot and can automatically restore the old image.
Its manual rollback also has an unretained-image override. Rolling back to a
version without normalization reopens the defect; the deployment can no longer
be reported as protected by this fix. Document this consequence in the rollout
instructions and issue evidence. Keep those automatic and manual rollback
mechanisms; a new Auth key-compatibility deployment gate is outside #2069.

Do not migrate the old raw-address counter keys. They are hashes of opaque
inputs and cannot be combined into prefix counters by inspecting Redis. Old
keys expire under their existing TTLs; the longest affected window is the
24-hour `auth_email_request` window. Changed key representations start new
budgets at activation, so this design accepts a one-time allowance reset for
those keys. Unchanged IPv4 keys need not reset. Do not flush unrelated counters.

## Verification boundaries

- Prove that two valid addresses in one /64 share `login_ip` and, for the same
  canonical email, `login_email`. Distinct /64 prefixes have independent
  budgets. Different emails in one prefix have independent `login_email`
  budgets while still sharing `login_ip`.
- Cover every IP-containing scope listed above, including the shared
  `auth_email_request` budget across register, resend and forgot-password.
  Preserve the token, recipient, user and Organization dimensions.
- Cover equivalent IPv6 spellings, different zone identifiers, IPv4 and both
  IPv4-mapped representations, and unchanged invalid or unavailable values.
  Keep BFF forwarding validation and non-rate-limit IP values intact.
- Prove that the non-consuming check and failure consumption select the same
  group, preserve fixed-window expiry and retry hints, and keep successful
  authentication from spending failed-proof budgets.
- Exercise normalized grouping on both Redis and the fallback, including
  non-consuming checks, failure consumption and the existing unavailable
  signal. Document the mixed-version drain period, the one-time new allowance
  for changed keys and the effect of rollback. Production evidence must identify
  the served release and completed drain before claiming full protection.
- Run `bun run check:changed` and `bun run verify` before handoff.

BFF owner confirmation remains external evidence to collect under #2069.
This accepted design is not implementation or deployment evidence.

## Amended 2026-12-04 — issue #2149: aggregate Argon2 caller ceiling

The per-/64 budgets above do not bound an anonymous flood distributed across
many /64s. Add one shared `auth_argon2_prefix` dimension, grouping IPv6 by /48
and IPv4 by /24. IPv4-mapped IPv6 addresses share the plain IPv4 /24 key.
Reuse `authCallerGroup` canonicalization, including stripping zone identifiers;
invalid or unavailable values such as `unknown` remain unchanged opaque keys.
Keep the existing /64 and whole-IPv4 caller keys and their budgets.

The aggregate allows 100 counted attempts per fixed five-minute window, defined
beside `LOGIN_RATE_LIMITS`, without a runtime setting. Share this counter across
login, Customer Web BFF password login, password change, MFA enrollment,
password-based MFA removal, MFA recovery-code regeneration, and registration:

- Routes using the login limits check the aggregate without consuming it before
  hashing, including the unknown-email `ARGON2ID_DUMMY_HASH`, and consume it
  with the existing failed-proof budgets on failure. Successful authentication
  and a login awaiting a second factor spend nothing. A successful login's hash
  upgrade needs no separate check. MFA confirmation and code-based removal keep
  using these same shared login checks and failure budgets.
- Registration consumes the aggregate only after its existing registration
  budgets admit the attempt, immediately before hashing. Attempts refused by
  `register_ip` or the email limit do not spend the aggregate.
- Preserve each route's existing caller address selection. Customer Web password
  login uses the validated BFF-forwarded visitor address already used by
  `login_ip`, never the BFF peer address (ADR-0086, #622).

Password reset, email verification (browser and BFF), and own-account closure
are outside the aggregate: each computes a hash only after a valid emailed token
or an authenticated session, which the anonymous flood does not hold, and each
keeps its existing budgets. Reset requires a valid unexpired reset token;
verification returns before hashing when no live verification credential exists;
closure requires a live authenticated session and retains its user/IP budgets.
The BFF verification address contract remains unchanged.

The arithmetic is 100 / 300 seconds = 0.33 hashes/second, about 2.8% of one
process's measured 11.7 verifies/second at the ADR-0080 profile (64 MiB, three
passes, one lane, two slots). About 35 aggregates are needed to fill both slots,
instead of about 175 /64 groups. Checks remain non-consuming snapshots:
concurrent requests admitted before the aggregate fills can overshoot by the
work already admitted to the two slots and bounded eight-entry Argon2 queue.

Legitimate users behind one /48 or /24 share 100 failed proofs per five minutes;
registration attempts that reach hashing also spend that shared allowance. This
collateral can refuse a correct proof until the fixed window expires. Refuse with
the existing `429 RATE_LIMITED` error. For a refusal caused only by
`auth_argon2_prefix`, jitter
the remaining-window retry hint by ±20%, with a minimum of one second; the
envelope and `Retry-After` header carry that same hint (the header rounds up to
whole seconds). If another dimension also refuses, retain the longest exact
remaining wait and its existing behavior.

An attacker with more than about 35 aggregates can still fill the slots; the
human challenge in [#1082](https://github.com/AiHub-Ecosystem/aihub-be/issues/1082)
covers that residual risk. This ceiling is the minimum bound independent of that
challenge. The Redis outage fallback remains best-effort per process, and a
mixed-version rollout or rollback to a version without this aggregate does not
provide the new shared ceiling until all traffic-serving processes run it.
