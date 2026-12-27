# ADR-0081: AIHUB owns the Customer Web Web Session

- Status: Accepted
- Date: 2026-10-08
- Amends: [ADR-0046](0046-customer-web-aihub-auth-identity-boundary.md) — its "Session and authorization boundary" section
- Amended by: [ADR-0150](0150-revoke-individual-user-access-jwts.md) — adds individual User Access JWT revocation; the existing logout behavior remains unchanged
- Related: [#347](https://github.com/AiHub-Ecosystem/aihub-be/issues/347), [#345](https://github.com/AiHub-Ecosystem/aihub-be/issues/345), [ADR-0024](0024-rotating-refresh-session-boundary.md), [ADR-0025](0025-password-recovery-boundary.md), [ADR-0054](0054-verification-sign-in-bound-to-signup-browser.md)

The Customer Web login session becomes a first-class AIHUB concept, the **Web Session**, stored in AIHUB's own Postgres. This amends ADR-0046, which put that session in a dedicated Redis owned by the BFF. It does not rewrite ADR-0046: the browser-holds-only-an-opaque-cookie rule, the 30-day TTL, the fail-closed cutover, and the membership decision cache all survive unchanged.

## Recorded conflict

#345 said "ADR-0046 documents". This repo amends an accepted ADR instead of rewriting it, so the decision lives here and ADR-0046 carries an annotation pointing forward. Its original text stays readable as the decision that was superseded.

#347 originally reused the browser verification IP dimension for the BFF. The deployed proxy supplies a shared peer IP, so that would cap all Customer Web confirmations at ten per five minutes. BFF verification instead applies the same attempt budget to each verification token hash in a separate `web_session_verification_token` dimension; browser verification keeps `verify_ip` unchanged.

Issue #436 extends that rule to every Web Session route. The BFF's observed address is never a rate-limit key. After the client-secret guard succeeds, AIHUB accepts `X-AIHUB-End-User-IP` only when it contains one valid IP address; the BFF must overwrite any incoming header with the address it observed. Password login requires that address and uses it for `login_ip` and the caller-and-email `login_email` key; if it is absent or invalid, AIHUB returns `AUTH_WEB_SESSION_UNAVAILABLE` before credential lookup. Exchange uses a valid address for `web_session_exchange_ip` when supplied and always keeps `web_session_exchange_token` keyed by the token hash, so it can still reject a bad token without relying on the BFF address. The Customer Web BFF must send this header before the Web Session login change is deployed. Verification keeps its per-token-hash `web_session_verification_token` budget, and logout has no failure budget. Application request logs continue to record the network address AIHUB observed, which is the BFF.

## What a Web Session is

A Web Session is not a Refresh Session. It has no Refresh Token Family, its token does not rotate, and it lives in its own table rather than `refresh_tokens`.

- Its credential is an opaque 32-byte CSPRNG value. AIHUB stores only its SHA-256 hash, so a database leak reveals no usable session.
- Lifetime is 30 days sliding with no absolute cap. A successful exchange renews the expiry, and the renewal writes at most once an hour. Renewal only ever moves the expiry forward, and never applies to a revoked or expired session — which is why concurrent BFF requests need no lock.
- One verification token creates at most one session in total, whether a Web Session or a Refresh Session. Both kinds pass through the same one-time claim, so that guarantee is a property of the claim rather than of two code paths agreeing.
- Logout revokes only the presented session, idempotently. There is no log-out-all-devices route, no session listing, and no per-user cap.
- A password reset ends every Web Session of the account inside the transaction that already ends every Refresh Token Family.
- A disabled account cannot exchange its session and its sessions stay in place, so disabling takes effect quickly without destroying audit state.

Exchange expiry is decided against PostgreSQL `clock_timestamp()` at each
durable admission point, after any row-lock wait. Transaction-start time and the
application request-entry time cannot authorize renewal or key binding. The
renewal transaction checks that the old expiry is still in the future and sets
the new expiry to the sampled admission time plus the sliding lifetime; the
final exchangeability read also checks the database clock before the signed JWT
is returned.

## The server-to-server boundary

The four Web Session routes are for the Customer Web BFF only, authenticated by one static client secret in a dedicated header, compared in constant time and checked by a presentation guard before body validation or any credential or session lookup. The Web Session token travels in the request body only; offered in a cookie, an `Authorization` header, or a query parameter it is refused. A stolen Web Session token alone is therefore not usable against AIHUB.

The BFF exchanges a session for a short-lived User Access JWT on demand, which it may cache in process until shortly before it expires. AIHUB signs the JWT before the final durable session check and returns it only after renewal and a fresh validity read succeed. Revocation committed during signing or renewal refuses the exchange, including when renewal was throttled. Store failures return `503` without a credential. AIHUB stores no JWT and keeps no revocation list, so a JWT signed before a logout can stay valid for up to 15 minutes — the same window the Bearer boundary already has. An invalid, expired, revoked, unknown or malformed session answers one generic `401`; an infrastructure failure answers `503` with no credential, so the BFF can keep its cookie and tell a temporary fault from a bad session.

## Consequences

- The BFF stops needing a dedicated session Redis. AiHub-Frontend#50 removes it after this ships.
- A session state outage is a control-plane database concern, so backup, inspection and incident response use the store AIHUB already runs.
- Expired and revoked rows are not purged yet. This is a deliberate ceiling: add a scheduled purge when the table grows enough to matter.
- Existing Bearer-token and API-key clients see no change. The Web Session routes are additive and may deploy before the frontend cutover.
- Release depends on a coordinated Vault/image cutover: provision the KV value first, hold CD before manifest sync, and stop old-image consumers before rendering the new `web-session` root key. The old reader rejects that key, while the new production/staging image refuses to boot without it. Replace the image in the same maintenance window; rollback restores an old-compatible render before starting the old image. See the [release runbook](../operations/deploy-vps.md#release-order-when-a-rollout-adds-a-runtime-secret).
- Existing frontend Redis sessions are not migrated. At cutover users sign in again once and the flow fails closed, following ADR-0046's "Session state is never migrated".

Production and staging validate the required `web-session.client_secret` in the rendered Vault bundle at startup. They need no copy in the host environment or Docker metadata. The schema variable remains an optional development/test env-mode input; without it, the presentation guard returns `503`.

## Google login handoff

The future Google sign-in from #93 creates a **Web Session**, not a refresh credential. The exchanged authorization code yields a Web Session the BFF holds the same way a password login does; no Refresh Token Family is created for it. This ADR records the decision only — #93 owns the implementation.
