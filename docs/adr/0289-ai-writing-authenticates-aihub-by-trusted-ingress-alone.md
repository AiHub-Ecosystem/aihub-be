# ADR-0289: AI Writing authenticates AIHUB by trusted ingress alone

- Status: Accepted; step 3.1 implemented, release and Vault removal pending
- Date: 2026-12-29
- Approval: Approved by AIHUB owner @lengocanh2005it on 2026-12-31.
- Amends: [ADR-0005](0005-internal-eddsa-jwt.md) for AI Writing grading and exercise dispatches; the separate privacy-erasure credential and Writing Dev Sandbox practice token remain unchanged.
- Related issues: [#313](https://github.com/AiHub-Ecosystem/aihub-be/issues/313), [#301](https://github.com/AiHub-Ecosystem/aihub-be/issues/301), [#2504](https://github.com/AiHub-Ecosystem/aihub-be/issues/2504), [#2706](https://github.com/AiHub-Ecosystem/aihub-be/issues/2706), [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259), [#365](https://github.com/AiHub-Ecosystem/aihub-be/issues/365), [#73](https://github.com/AiHub-Ecosystem/aihub-be/issues/73)
- Related ADRs: [ADR-0011](0011-docker-compose-single-vps.md), [ADR-0013](0013-vault-runtime-secret-management.md), [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md), [ADR-0254](0254-persist-writing-practice-history-behind-an-embedded-iframe.md)

## Context

[ADR-0005](0005-internal-eddsa-jwt.md) planned a short-lived signed token per AI Service request. Phase 1 shipped a static token instead, and for AI Writing that token is a shared JWT with `role=Admin`, issued on 2026-09-07 and valid until 2100-01-01 ([#313](https://github.com/AiHub-Ecosystem/aihub-be/issues/313), re-checked 2026-12-25). Every `ai-writing` dispatch still sends it as `Authorization: Bearer`, and the Writing canary calls the provider with it.

Since 2026-12-27, AI Writing (`api-ielts-writing`) accepts AIHUB by a different rule:

- A request is AIHUB's when it carries the three `X-AIHUB-*` identity headers ([ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md)) and comes from an AIHUB source address. The provider checks the address at its edge and again in the application.
- An outside request with these headers gets `403`, and the application is no longer reachable directly from outside. AIHUB observed both on 2026-12-27 ([#2504](https://github.com/AiHub-Ecosystem/aihub-be/issues/2504#issuecomment-8121557368)).
- A request without the headers is treated as a direct WISPACE call. Through AIHUB, this refused `/v1` grading until [#2706](https://github.com/AiHub-Ecosystem/aihub-be/issues/2706).

Since #2708 (released 2026-12-29), every `ai-writing` adapter sends the identity headers: `/v1` Task 1 and Task 2 grading, `/v2` grading, micro exercises, practice-session exercises, Long Writing creation and stored-exercise grading. A synthetic `/v1` Task 1 and Task 2 grade through Sandbox succeeded with the provider reporting authentication by identity headers.

On 2026-12-28 the Writing provider [stated on #2504](https://github.com/AiHub-Ecosystem/aihub-be/issues/2504#issuecomment-8155897705) that AIHUB no longer needs the legacy JWT for `api-ielts-writing`, that the token dates from WISPACE's direct calls to the old AI server, and that AIHUB can remove it and record in an ADR whether trusted ingress alone is accepted. #313 asks for an AIHUB-only token without admin rights and with an expiry of 90 days or less, and, if that is not possible, for the risk acceptance and its owner in an ADR.

## Decision

1. **Scope.** This covers AIHUB's calls to AI Writing for grading and exercises, that is every adapter whose downstream is `ai-writing`, in Production and Sandbox. It does not cover:
   - the Writing privacy erasure call, which keeps its separate bearer credential (ADR-0254 decision 25, [#2259](https://github.com/AiHub-Ecosystem/aihub-be/issues/2259));
   - Sandbox practice calls routed to Writing Dev with the practice preview token, until Writing Dev is confirmed to apply the same ingress rule;
   - AI Speaking, whose credential questions stay in #313.
2. **Authentication.** AIHUB is authenticated to AI Writing by trusted ingress alone: the three identity headers, accepted only from AIHUB's source addresses at the provider's edge and in its application. AIHUB sends no bearer credential on these calls.
3. **Retire the shared token, in this order.**
   1. Stop sending `Authorization` on `ai-writing` dispatch, make the `ai-writing` token optional in the runtime secret bundle and `DOWNSTREAM_AI_WRITING_TOKEN`, and have the canary authenticate the same way.
   2. After release, one synthetic grade per operation family succeeds through Sandbox, and the Production canary passes, without the token.
   3. Write a new version of each `ai-writing` Vault bundle without the token, then destroy the older versions that hold it. Delete every copy held outside Vault, including the developer-workstation copy recorded in #313.
   4. The Writing provider stops accepting the legacy JWT. AIHUB cannot revoke it. On 2026-12-29 the provider [said on #2504](https://github.com/AiHub-Ecosystem/aihub-be/issues/2504#issuecomment-8194611883) that it will do so only after WISPACE calls the AI Server fully through AIHUB, which has no date yet ([#301](https://github.com/AiHub-Ecosystem/aihub-be/issues/301)).
4. **Risk owner.** The AIHUB owner who approves this record owns the accepted risk below and reviews it at each revisit trigger.
5. **Revisit triggers.** Reopen this decision when any of these happens:
   - AI Writing can verify a per-request signed token ([ADR-0005](0005-internal-eddsa-jwt.md), [#73](https://github.com/AiHub-Ecosystem/aihub-be/issues/73)), or AI Speaking adopts one;
   - another workload starts sending from AIHUB's source addresses, or AIHUB moves to a different host or address;
   - the provider's edge or application allowlist changes, or the service becomes reachable another way;
   - an incident involves a forged identity header or the provider's ingress.

## Consequences

- **What is gained.** A never-expiring admin credential that another application also held leaves AIHUB. One fewer long-lived secret needs rotation ([#365](https://github.com/AiHub-Ecosystem/aihub-be/issues/365)), and no AIHUB copy remains to leak.
- **Accepted risk.** The provider has no cryptographic proof that a request came from AIHUB. It trusts the network origin. Anything that can send from an AIHUB source address can present any Organization and End-User pair, and the provider would grade, store and return data under it. That includes every process and container on the AIHUB host.
- **Sandbox and Production are not separated by the provider.** Both tiers run on one host ([ADR-0011](0011-docker-compose-single-vps.md)) and Sandbox already calls the Production provider, so the allowlist cannot tell the tiers apart. AIHUB's own tier and tenant checks before dispatch remain the only boundary between them.
- **Why this is acceptable now.** The shared token did not prevent any of this: it was static, shared with another application, and grants more than the headers do. The address check runs at two layers, the direct listener is closed, and erasure still needs its own credential, so trusted ingress alone cannot delete provider data.
- **#313 criteria.** For AI Writing grading, this record answers the token criteria by removing the token rather than replacing it. The criterion that no AIHUB environment holds the shared token is met only after step 3.3. The AI Speaking criteria are unchanged.
- **The legacy JWT outlives AIHUB's use of it.** The provider keeps accepting it until WISPACE goes fully through AIHUB (step 3.4), so a copy that leaks before then can still be used against the provider. Steps 3.1 to 3.3 do not wait for that: removing every AIHUB copy is what limits this exposure on AIHUB's side.
- **Not verified by AIHUB.** The provider's allowlist contents, and whether Writing Dev applies the same rule, are provider statements, not AIHUB observations.
