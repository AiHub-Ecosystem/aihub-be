# Architecture Decision Records

Sequential immutable log. Numbering is continuous; never renumber or reuse an
identifier. Duplicate identifiers found under #1670 were renumbered once;
`check-doc-drift` now fails on any future collision. Each file carries its own
`Status:` line; accepted decisions are
replaced by a successor that links back, never by editing history away.

## Numbering note: 0001–0012

ADRs 0001–0012 were decided on 2026-09-07 inside the implementation
specification suite
([10-deployment-roadmap §O](../superpowers/specs/2026-09-07-aihub/10-deployment-roadmap.md))
but never written up as files. The first file recorded was
[0013](0013-vault-runtime-secret-management.md), which took the next number.
This gap is intentional: the numbers stay reserved for those decisions, and
[the retroactive records](0001-nestjs-fastify-single-application.md)
(added 2026-11-07) now occupy them. Do not renumber 0013 onward.

| ADR                                                                      | Title                                                                              | Status                                                              |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [0001](0001-nestjs-fastify-single-application.md)                        | NestJS + Fastify as one application, no separate data plane                        | Accepted                                                            |
| [0002](0002-postgresql-control-plane-pruned-tables.md)                   | PostgreSQL control plane with a pruned table set                                   | Accepted                                                            |
| [0003](0003-api-keys-sha256-not-slow-hash.md)                            | API keys use SHA-256 hashes, not bcrypt/argon2                                     | Accepted                                                            |
| [0004](0004-signed-user-assertions-jwks.md)                              | Signed User Assertions verified against per-organization JWKS                      | Accepted; amended by ADR-0053                                       |
| [0005](0005-internal-eddsa-jwt.md)                                       | Internal EdDSA JWT for AIHUB-to-AI-service authentication                          | Accepted                                                            |
| [0006](0006-redis-scoped-role-fail-open.md)                              | Redis has a scoped role and fails open where blocking costs more                   | Accepted; graded routes amended by ADR-0116                         |
| [0007](0007-postgres-idempotency-no-distributed-locks.md)                | Postgres-backed idempotency without distributed locks                              | Accepted                                                            |
| [0008](0008-operation-catalog-in-code.md)                                | The operation catalog lives in code, not in the database                           | Accepted                                                            |
| [0009](0009-pure-downstream-adapters.md)                                 | Downstream adapters are pure functions without I/O                                 | Accepted                                                            |
| [0010](0010-meter-requests-and-tokens.md)                                | Meter both request counts and token metrics from day one                           | Accepted                                                            |
| [0011](0011-docker-compose-single-vps.md)                                | Docker Compose on a single VPS with documented exit triggers                       | Accepted; see ADR-0085 and ADR-0165                                 |
| [0012](0012-defer-distributed-tracing.md)                                | Defer distributed tracing in Stage A                                               | Superseded by ADR-0063                                              |
| [0013](0013-vault-runtime-secret-management.md)                          | Vault-backed runtime secret management                                             | Accepted; amended by ADR-0171                                       |
| [0171](0171-vault-runtime-login-requires-a-secret-id.md)                 | Vault runtime login requires a Secret ID as well as the role ID                    | Accepted; supersedes ADR-0170                                       |
| [0172](0172-writing-priority-errors-in-v2-grading.md)                    | Publish provider-ranked Writing priority errors in `/v2`                           | Accepted; amends ADR-0143; amended by ADR-0177                      |
| [0173](0173-gateway-prioritized-load-shedding.md)                        | The gateway sheds load by request tier and keeps the tier local                    | Accepted; amended by ADR-0227                                       |
| [0174](0174-bounded-uncached-api-key-lookups.md)                         | Bound uncached API-key lookups across the deployment                               | Accepted; amends ADR-0006 and ADR-0114                              |
| [0175](0175-single-use-environment-bound-user-assertions.md)             | Make Signed User Assertions single-use per Organization and environment            | Accepted; amends ADR-0006                                           |
| [0176](0176-dpop-binds-web-session-jwts.md)                              | DPoP binds Web Session User Access JWTs to a client key                            | Accepted; amends ADR-0022                                           |
| [0177](0177-sanitize-and-bound-ai-service-grading-responses.md)          | Sanitize and bound AI Service grading responses                                    | Accepted; amends ADR-0143 and ADR-0172                              |
| [0178](0178-registration-may-confirm-an-active-account.md)               | Registration may confirm that an email has an active account                       | Accepted; amends ADR-0022 and ADR-0123                              |
| [0179](0179-constrain-the-production-deploy-identity.md)                 | Constrain the production deploy identity                                           | Accepted; implementation pending                                    |
| [0180](0180-speaking-priority-errors-in-v2.md)                           | Publish Speaking priority errors in `/v2`                                          | Accepted                                                            |
| [0181](0181-scalar-renderer-1-83.md)                                     | Scalar renderer 1.83.0                                                             | Accepted                                                            |
| [0182](0182-security-reads-use-postgres-writer.md)                       | Keep security decisions on the PostgreSQL writer                                   | Accepted; implementation pending                                    |
| [0183](0183-explicit-request-context-stays-the-default.md)               | Keep explicit request context as the default                                       | Accepted                                                            |
| [0201](0201-pace-ai-service-recovery.md)                                 | Pace recovery across AIHUB tiers and slots                                         | Accepted; implementation pending                                    |
| [0202](0202-writing-practice-sessions.md)                                | Add Writing practice sessions to Public API v2                                     | Accepted. Production pending. Amended by ADR-0215.                  |
| [0203](0203-authentication-caller-budgets-group-ipv6-prefixes.md)        | Group IPv6 addresses for authentication caller budgets                             | Accepted                                                            |
| [0205](0205-issue-restricted-sandbox-api-trial-keys.md)                  | Issue restricted Sandbox API trial keys from the public demo                       | Accepted; implementation pending                                    |
| [0206](0206-bearer-request-rate-limit-fails-open.md)                     | The Bearer Request Rate Limit fails open to process-local counters                 | Accepted; amended by ADR-0207 and ADR-0228                          |
| [0207](0207-identity-config-save-admission.md)                           | Count identity configuration save attempts before HTTP validation                  | Accepted; amends ADR-0206                                           |
| [0208](0208-speaking-result-ownership-erasure-and-job-completion.md)     | Coordinate Speaking result ownership erasure with job completion                   | Accepted; local implementation complete; amends ADR-0159            |
| [0209](0209-user-account-closure.md)                                     | User Account closure                                                               | Accepted. Amendments listed in the record.                          |
| [0210](0210-account-closure-releases-memberships.md)                     | Account closure releases memberships in its own transaction                        | Accepted; amends ADR-0209                                           |
| [0211](0211-concurrency-permit-ownership.md)                             | Concurrency permits distinguish overlapping Speaking job claims                    | Accepted; amended by ADR-0212                                       |
| [0212](0212-renew-concurrency-permits-during-execution.md)               | Renew concurrency permits during graded execution                                  | Accepted                                                            |
| [0213](0213-resumable-user-account-erasure.md)                           | Confirm User Account erasure before releasing the email                            | Accepted. Amends ADR-0209. Amended by ADR-0216.                     |
| [0214](0214-erase-closed-account-avatars-at-origin.md)                   | Erase closed-account Avatars at the origin before removing their record            | Accepted. Origin rollout check pending.                             |
| [0215](0215-sandbox-writing-practice-session-upstream-assignment.md)     | Keep Sandbox Writing practice sessions on their assigned upstream                  | Accepted. Sandbox cutover pending. Amends ADR-0202.                 |
| [0216](0216-redact-ownership-transfer-audit-detail.md)                   | Redact closed-account ownership transfer audit detail                              | Accepted. Rollout verification pending.                             |
| [0217](0217-serialize-global-refresh-session-revocation.md)              | Serialize global Refresh Session revocation with token rotation                    | Accepted. Amends ADR-0158.                                          |
| [0218](0218-ai-service-dispatch-fair-share.md)                           | AI Service Dispatch Fair Share                                                     | Accepted. Builds on ADR-0185. Amended by ADR-0227.                  |
| [0219](0219-undeliverable-recipient-list.md)                             | Undeliverable Recipient List                                                       | Accepted. Receiver pending (#2239).                                 |
| [0220](0220-authenticate-practice-content-with-organization-api-keys.md) | Authenticate Practice Content with Organization API keys                           | Accepted. Amends ADR-0168.                                          |
| [0221](0221-suspend-model-operations.md)                                 | Suspend model operations through the Production control plane                      | Accepted. Implementation pending. Amends ADR-0057.                  |
| [0222](0222-sandbox-dispatch-budget-creator-account-cap.md)              | Cap self-serve Sandbox dispatches by creating User Account                         | Accepted. Amends ADR-0095.                                          |
| [0223](0223-resend-delivery-event-receiver.md)                           | Receive and deduplicate Resend delivery events                                     | Accepted. Receiver implementation pending (#2239).                  |
| [0224](0224-password-change-cancels-unused-verification-sign-in.md)      | Password change cancels unused Verification Sign-in capabilities                   | Implemented; production verification pending (#2170).               |
| [0225](0225-undeliverable-recipient-operations.md)                       | Operate and alert on Undeliverable Recipients                                      | Accepted; implementation pending (#2240).                           |
| [0226](0226-fence-api-key-cache-invalidation.md)                         | Fence stale API-key cache writes and guard local hits with invalidation tombstones | Accepted; amends ADR-0114 and ADR-0034.                             |
| [0227](0227-coordinate-adaptive-dispatch-and-fair-share.md)              | Coordinate adaptive dispatch and Fair Share                                        | Accepted. Amends ADR-0173 and ADR-0218 (#2219).                     |
| [0228](0228-gateway-rate-window-clock-and-format-cutover.md)             | Use Redis time for Gateway rate windows and gate the format cutover                | Implemented locally; production pending (#2243).                    |
| [0229](0229-spend-bearer-budget-before-authoritative-reads.md)           | Spend the Bearer budget before the authoritative authorization reads               | Accepted; amends ADR-0206 (#2267).                                  |
| [0230](0230-verified-bun-toolchain-pin-and-refresh-rule.md)              | Acquire Bun as a digest-verified tarball and refresh the pin on security releases  | Accepted; amends ADR-0161 and ADR-0139 (#2122).                     |
| [0231](0231-durable-cross-store-erasure-recovery.md)                     | Run cross-store erasure through durable forward recovery                           | Accepted (#407).                                                    |
| [0232](0232-business-module-layout-by-feature-count.md)                  | Organize business modules by feature count                                         | Implemented locally (#1579).                                        |
| [0233](0233-rotate-the-mfa-keyring-by-resealing-factors.md)              | Rotate the MFA keyring by re-sealing factors                                       | Accepted; amends ADR-0087 (#859).                                   |
| [0234](0234-keep-recipient-protection-across-outbox-key-retirement.md)   | Keep recipient protection across outbox-key retirement                             | Accepted; amends ADR-0219/0225. Implemented (#2307).                |
| [0235](0235-withdraw-slot-local-failures-without-failover.md)            | Withdraw a runtime slot only for its own failure, without failover                 | Accepted; amends ADR-0085. Host drill pending (#544).               |
| [0237](0237-defer-per-service-dispatch-preparation-strategy.md)          | Defer per-service dispatch preparation strategies                                  | Accepted — deferred pending a second service-specific case (#2327). |
