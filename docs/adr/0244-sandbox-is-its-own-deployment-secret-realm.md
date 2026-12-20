# ADR-0244: Sandbox is its own Deployment secret realm

- Status: Accepted; implemented and released (#351); amended by ADR-0245, ADR-0246 and ADR-0273.
- Date: 2026-12-08
- Approval: User accepted the recommended answers to Q1–Q17 in the issue #351 design discussion and confirmed the shared understanding on 2026-12-08.
- Related issue: [#351](https://github.com/AiHub-Ecosystem/aihub-be/issues/351)
- Amends: [ADR-0013](0013-vault-runtime-secret-management.md) (one Vault realm and one rendered bundle per deployment), [ADR-0243](0243-runtime-tier-is-a-verified-trust-boundary.md) (removes its residual risk once implemented).
- Related: [ADR-0056](0056-customer-sandbox-test-tier.md), [ADR-0171](0171-vault-runtime-login-requires-a-secret-id.md), [#298](https://github.com/AiHub-Ecosystem/aihub-be/issues/298), [#442](https://github.com/AiHub-Ecosystem/aihub-be/issues/442).
- Replaces the reverted ADR-0105 (commit `23c67eaa`, reverted in `57afc075`), whose revert no longer applies to the current code.

## Context

One Vault AppRole (`aihub-production-runtime`), one Vault Agent and one rendered secret directory serve both Runtime tiers. Every app and migration container of both tiers mounts that directory, so the Sandbox process can read the Production database and Redis logins, the User Access JWT signing key, the Resend, SeaweedFS, email-outbox, auth-MFA and web-session secrets, and Production can read the Sandbox assertion signing key. A live check on 2026-12-08 found:

- both database URLs log in as `aihub_admin`, a superuser shared with other applications on the same server;
- both Redis URLs log in as `default` (`+@all ~*`), also used by another application;
- a least-privilege Postgres role `aihub_sandbox_runtime` (owner of `aihub_sandbox`, no CONNECT on `aihub`) and a Redis ACL user of the same name already exist, unused.

The Sandbox is the free test tier open to every customer API key, so it is the larger attack surface. ADR-0243 stops a wrongly declared process acting on the other tier, but not reading its credentials.

ADR-0105 split the realms in October 2026 and was reverted because it merged before its Vault data existed, so every deploy of `main` would have failed.

## Decision

1. **One realm per tier.** Each Runtime tier owns its own Deployment secret realm. A Sandbox process holds no Production credential and a Production process holds no Sandbox credential.
2. **Named Shared connections only.** Three least-privilege credentials reach Production state from Sandbox by design (ADR-0056): the control-plane reader of Production Organization and API-key records, the email daily-budget login and the email send-rate Redis user. They are the only credentials held across tiers. The two email limits live at `secret/aihub/shared/*`, readable by both tier policies; the control-plane reader is used only by Sandbox and lives in the Sandbox realm.
3. **Vault layout.** Sandbox documents live at `secret/aihub/sandbox/<name>`, mirroring the Production document names. Sandbox has its own policy and AppRole (`aihub-sandbox-runtime`) with its own Secret ID, its own Agent and its own rendered directory. Only Sandbox services mount the Sandbox directory, and only Production services mount the Production one; the Production policy loses read access to `sandbox-assertion`. Both Agents reach Vault through the same NAT source, so the Sandbox Secret ID carries the same address binding as Production's and the Secret ID itself is the boundary.
4. **New Sandbox values.** Sandbox gets its own database login (`aihub_sandbox_runtime`, which also runs Sandbox migrations after it takes ownership of every object in `aihub_sandbox`), its own Redis, User Access JWT key, email-outbox keys, auth-MFA keys, SeaweedFS identity limited to the Sandbox buckets, and a sending-only Resend key.
5. **Sandbox has its own Redis instance.** A logical database on the shared server is not an access boundary (every connection starts in database 0 before `SELECT`), and pub/sub is server-wide, so the two tiers shared the token-revocation channel. A key prefix with an ACL user was rejected after a code review: `keyPrefix` does not cover channels or `SCAN` patterns, BullMQ refuses a prefixed client, and every missed client would fail with `NOPERM` only at run time. `redis-sandbox` runs in the AIHUB Compose project with its own password, keeps index `/1` so the boot proof of ADR-0243 is unchanged, and holds cache, counter and queue state only. Sandbox keys on the shared server are dropped at cutover, not migrated. The email send-rate counter stays on the shared server as a Shared connection. ADR-0245 moves Production to its own Redis and the counter to `redis-production`.
6. **Named exceptions.** The `ai-speaking`, `ai-writing` and `legacy-content-backend` credentials are issued by the downstream services, which serve both tiers on one URL. Until they issue Sandbox credentials, the Sandbox realm holds copies of the Production values, tracked as a follow-up issue. The web-session client secret is copied too: the Sandbox frontend shares it with Production and could not switch at the cutover, so it moves to its own value when the frontend can, tracked as a follow-up. Sandbox provisioning refuses any other Sandbox value that repeats a Production one, and exempts exactly these four copies; each is removed from this decision and from that exemption list when its Sandbox credential is issued (#2374).
7. **No carried keys.** Sandbox does not keep Production keys to decrypt data written before the cutover. Sandbox email deliveries already sent become unreadable and Sandbox web sessions end; the cutover proceeds only when no Sandbox email delivery is pending.
8. **Fail closed.** The runtime loader refuses to boot a Sandbox process whose bundle carries a Production field, and a Production process whose bundle carries a Sandbox field. The Compose check fails when a service mounts the other tier's directory.
9. **Provision before merge.** Vault policy, AppRole, KV data, host Secret ID files and the Sandbox Agent exist and render before any change that requires them reaches `main`. The Production bundle is stripped of Sandbox fields last.

## Consequences

- A compromised Sandbox process can no longer read or use Production credentials, beyond the Shared connections and the downstream copies in decision 6.
- ADR-0243's residual risk is removed once this decision is implemented.
- **Residual risk:** Production still logs in as `aihub_admin` and Redis `default`, which can reach `aihub_sandbox`. Production no longer holds a Sandbox credential, but it can still reach the Sandbox database until #298 gives Production least-privilege Postgres roles. Redis `default` cannot reach Sandbox state, which now lives on `redis-sandbox`.
- **Not rotated:** the Production database, Redis and JWT credentials that Sandbox could read before the cutover are not rotated here. `aihub_admin` and Redis `default` are shared with other applications, and the JWT verifier accepts one `kid`, so rotating the key would sign every user out. Follow-up issues track a Redis `default` rotation and multi-`kid` verification.
- Sandbox users sign in again after the cutover, because the Sandbox signs User Access JWTs with its own key.
- `operation:suspend` for `sandbox` or `both` still runs from Production, which alone writes the control plane, but it no longer holds the Sandbox runtime database. It suspends the operation in Sandbox and exits `3` with the Sandbox drain unconfirmed.
- The cutover is a provisioning procedure in `docs/operations/deploy-vps.md`, not only a code change.
