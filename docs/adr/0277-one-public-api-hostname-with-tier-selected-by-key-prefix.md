# ADR-0277: One public API hostname, with the Runtime tier selected by the API-key prefix

- Status: Accepted; implementation pending in [#2507](https://github.com/AiHub-Ecosystem/aihub-be/issues/2507) and [#2508](https://github.com/AiHub-Ecosystem/aihub-be/issues/2508)
- Date: 2026-12-22
- Approval: The AIHUB owner reviewed the draft and accepted it for #2506 on 2026-12-22.
- Related issue: [#2506](https://github.com/AiHub-Ecosystem/aihub-be/issues/2506)
- Amends: [ADR-0017](0017-sandbox-environment-boundary.md) and [ADR-0056](0056-customer-sandbox-test-tier.md) (customers reach Sandbox only through its own hostname), [ADR-0095](0095-demo-environments-and-sandbox-allowance-policy.md) (the prefix is a routing hint for the Customer Web only), [ADR-0215](0215-sandbox-writing-practice-session-upstream-assignment.md) (the practice-session block covers the Sandbox virtual host only)
- Related: [ADR-0079](0079-managed-nginx-configuration-on-shared-vps.md), [ADR-0243](0243-runtime-tier-is-a-verified-trust-boundary.md), [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md), [ADR-0245](0245-each-runtime-tier-has-its-own-redis-on-the-app-host.md)

## Context

Production answers on `api.aihubproduction.com` and Sandbox on
`sandbox.aihubproduction.com`. Host nginx sends each hostname to its own
container, and the application resolves the environment from the `Host` header.
The API key does not select the environment; it is only checked against it.

A customer therefore changes two settings together, the base URL and the key,
to move between Sandbox and Production. Since ADR-0095 a new key names its
environment in its prefix, `aihub_sandbox_` or `aihub_prod_`, so the hostname
repeats what the key already says.

Two things keep the prefix from being a complete answer:

- Keys issued before ADR-0095 start with `aihub_sk_`, which names no
  environment. Some of them allow more than one. AIHUB stores only a hash, so
  their prefix cannot be rewritten.
- Some routes carry no API key, including login and Web Sessions.

## Decision

1. **One hostname for customers.** `https://api.aihubproduction.com` is the base
   URL customers use for both tiers.
2. **The edge routes by prefix.** On that hostname, a request whose `X-API-Key`
   starts with `aihub_sandbox_` goes to the Sandbox container. Every other
   request goes to Production: `aihub_prod_` keys, `aihub_sk_` keys, malformed
   keys, and requests without a key.
3. **The prefix never authorizes.** The selected tier still verifies the key hash
   and the stored `allowed_environments`. An altered prefix changes the hash, so
   the key is refused wherever it lands.
4. **The tiers stay separate.** Containers, databases, Redis instances, secret
   realms and deployment slots do not change (ADR-0243, ADR-0244, ADR-0245).
5. **Application environment resolution does not change.** The edge sends the
   Sandbox container its own hostname as `Host` and `X-Forwarded-Host`, set from
   fixed configuration and never from a client header.
6. **Legacy keys are not guessed.** An `aihub_sk_` key on the shared hostname runs
   in Production. One that allows only Sandbox is refused there with
   `ENVIRONMENT_NOT_ALLOWED`. Its holder rotates it, or keeps using the Sandbox
   hostname.
7. **Routes without an API key reach Production** on the shared hostname. The
   Sandbox Customer Web BFF keeps using the Sandbox hostname for login and Web
   Sessions.
8. **Gates come before routing.** Sandbox route withdrawal, rate maintenance and
   the ADR-0215 practice-session block must cover Sandbox-key traffic on the
   shared hostname before that traffic is routed to Sandbox
   ([#2507](https://github.com/AiHub-Ecosystem/aihub-be/issues/2507), then
   [#2508](https://github.com/AiHub-Ecosystem/aihub-be/issues/2508)).
9. **Edge limits are counted per tier** as well as per address, so Sandbox load
   does not use up the Production allowance of the same address.
10. **The Sandbox hostname stays.** `sandbox.aihubproduction.com` keeps its current
    behavior. This record sets no retirement date;
    [#2510](https://github.com/AiHub-Ecosystem/aihub-be/issues/2510) owns that
    decision.

## Alternatives considered

- **Keep two hostnames.** No work and the strongest protection against using the
  wrong key, but customers keep changing the URL and the key together.
- **A path prefix per tier**, such as `/sandbox/v2/...`. It covers routes without
  a key, but customers still change the URL, and every published path gains a
  second form.
- **Look up the key at the edge.** It would route `aihub_sk_` keys, but the edge
  would need control-plane access and a database read before the application's own
  limits apply. A key that allows both tiers would still be ambiguous.
- **One container for both tiers.** It removes edge routing but undoes the secret,
  database and Redis separation of ADR-0244 and ADR-0245.

## Consequences

- A customer moves from Sandbox to Production by changing only the key.
- **A safeguard is lost.** Today a Production key used on the Sandbox hostname is
  refused. On the shared hostname the same mistake runs in Production and uses
  Production quota. The integration guide must warn about this
  ([#2509](https://github.com/AiHub-Ecosystem/aihub-be/issues/2509)).
- The edge now takes part in tier selection. A routing mistake cannot grant access
  across tiers, because each tier still checks the key, but it can refuse valid
  requests.
- Withdrawing Production or placing it in maintenance also stops Sandbox-key
  traffic on the shared hostname. The Sandbox hostname still serves during that
  time.
- A Sandbox-only `aihub_sk_` key that keeps calling the shared hostname adds to
  the authentication-failure counter of its client address in Production. That
  can delay other uncached key lookups from the same address on routes the
  counter gates; grading routes do not use that gate.
- A health probe without a key checks only Production on the shared hostname.
  Sandbox monitoring keeps using the Sandbox hostname.
- No API key is rotated or reissued by this decision.

## Confirmation

- #2508 exercises the routing against a real nginx in CI: each prefix, no key, an
  altered prefix, client-supplied forwarding headers, and a slot switch.
- #2507 shows each Sandbox gate holds on both hostnames.
- After deployment, a non-dispatching probe shows that an `aihub_sandbox_` prefix
  on the shared hostname reaches the Sandbox container.
