# ADR-0140: Tenant identity is the pair (Organization, End-User ID), carried as headers

- Status: Accepted — approved by AIHUB owner @lengocanh2005it on 2026-10-31 in [#70](https://github.com/AiHub-Ecosystem/aihub-be/issues/70). Decision 2 amended by [ADR-0254](0254-persist-writing-practice-history-behind-an-embedded-iframe.md): Writing receives the identity headers. Decisions 2 and 3 amended 2027-01-02 (#1456): a separate Organization value for Sandbox Speaking; aggregates and caller-chosen keys.
- Amended 2027-01-02 ([#1456](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456)), approved by the AIHUB owner: decision 3 separates a lookup by a provider-issued record ID, which answers not-found, from an aggregate read or a caller-chosen key, which answers as if the pair had no data. Decision 2 gives Sandbox its own Organization value at AI Speaking.
- Date: 2026-10-31
- Related: [ADR-0053](0053-optional-user-identity-verification.md), [ADR-0057](0057-graded-request-order-is-a-declared-contract.md), [ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md), [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md), [#70](https://github.com/AiHub-Ecosystem/aihub-be/issues/70), [#71](https://github.com/AiHub-Ecosystem/aihub-be/issues/71), [#72](https://github.com/AiHub-Ecosystem/aihub-be/issues/72), [#73](https://github.com/AiHub-Ecosystem/aihub-be/issues/73), [#74](https://github.com/AiHub-Ecosystem/aihub-be/issues/74)

## Context

An Organization signs a User Assertion whose `sub` is any identifier it chooses, or declares an End-User ID without signing ([ADR-0053](0053-optional-user-identity-verification.md)). Verification proves which Organization vouched for the value. It does not make the value unique across Organizations, so two Organizations can legitimately use `user_42` for two unrelated learners.

AIHUB authenticates the Organization from the API key and resolves the End-User ID against that Organization's identity configuration, so its own records are Organization-scoped. The AI services behind it are different: AI Speaking v2.4 stores each graded question and reads results back to aggregate Part and Test results, and its aggregation scopes by the `(org_id, user_id)` pair taken from the identity headers, and a result that belongs to another pair answers not-found. The v2.4 request has no `user_id` field. If AIHUB passed a tenant-local identifier into that namespace, one Organization's results could be combined with or read back as another's.

#72 chose how to carry tenant identity downstream; the decision lived only in an issue comment. This record keeps it and states its limits.

## Decision

1. **Identity is the pair `(Organization, End-User ID)`.** The Organization comes from the API key. The End-User ID, and whether it was verified (`signed_assertion`) or declared (`declared_id`), come from the resolved User Identity. A customer request cannot supply or override any of the three; identically named customer headers and `organization_id` or `user_id` fields are rejected or ignored, never forwarded.
2. **AIHUB sends the pair as headers, not as a qualified identifier.** Every AI Speaking request carries `X-AIHUB-Organization-Id` (the opaque `org_...` value unchanged), `X-AIHUB-User-Id` (unchanged, visible ASCII, at most 256 characters) and `X-AIHUB-User-Identity-Mode`. No composite or hashed identifier is built, except that AIHUB Sandbox sends AI Speaking a UUIDv5 of the Organization ID. AI Speaking runs one environment that both AIHUB tiers call, so the same pair would share stored results, aggregation, history and deletion between Sandbox and Production. The UUID namespace never changes, and Production sends `org_...` unchanged. AI Writing receives none today because it takes no user identifier; if a Writing API needs one it uses the same headers.
3. **The provider owns partitioning, and AIHUB cannot prove it from outside.** A provider scopes every stored record, read, aggregation and cache by the pair. What the response may reveal is the same in every case: nothing about another pair's data. How that looks depends on what the request names:
   - **A provider-issued record ID** (a stored exercise, result or response ID): a record belonging to another Organization or user answers not-found, not forbidden.
   - **An aggregate over the pair's own data** (Writing `GET /progress-insights`): the provider answers exactly as it does for a pair with no data, for example `200` with `NO_DATA`. Not-found is not required, because the request names no record. A failed read is still an error, never an empty result.
   - **A caller-chosen key** (a Writing practice `session_id`): the key is a name inside the pair's own namespace. Another pair using the same key gets its own independent record, never the other pair's record, and no response says that the key exists elsewhere.

   #70 closes only on written provider evidence about the version AIHUB production calls, recorded in the provider contract documents; evidence for a version that is not deployed does not count.

4. **AIHUB-owned records include the Organization wherever they mention an End-User ID.** Idempotency, usage, upload and replay records qualify their keys and filters by Organization, and tests pin it ([#1441](https://github.com/AiHub-Ecosystem/aihub-be/issues/1441), [#1442](https://github.com/AiHub-Ecosystem/aihub-be/issues/1442)). PostgreSQL row-level security stays an accepted backstop for AIHUB's own database ([ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md)); it does not reach the providers' storage.
5. **Retrieval by an identifier needs an AIHUB-side ownership check.** When AIHUB exposes an operation that returns a stored Speaking result by response, part or test identifier, AIHUB checks the pair itself before forwarding rather than relying only on the provider's not-found. No such operation exists today; the requirement belongs to the Public API v2 design ([ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md), [#1374](https://github.com/AiHub-Ecosystem/aihub-be/issues/1374)).
6. **The trust boundary is the Organization.** AIHUB guarantees isolation between Organizations. It does not guarantee isolation between users inside one Organization: the customer's backend decides which learner a `sub` names. Whether that is the final model is [#74](https://github.com/AiHub-Ecosystem/aihub-be/issues/74).

## Alternatives

- **Qualify the identifier** (`org_x:user_42`, or a hash of the pair): rejected. It rewrites the key under which the provider already stores history, so existing records stop matching; AIHUB would own a mapping and its lifecycle; and the provider could not partition or audit by Organization because it never sees one.
- **Isolate only in AIHUB:** impossible for data the providers store.
- **Rely on row-level security:** it protects AIHUB's database, not the providers'.

## Consequences

- Tenant isolation of provider-held data depends on provider behaviour AIHUB can only evidence, not enforce. Until the evidence covers the deployed version, #70 stays open.
- The headers are as trusted as the provider credential that accompanies them. Replacing that with a signed internal token is [#73](https://github.com/AiHub-Ecosystem/aihub-be/issues/73), a hardening of this decision rather than a change to it.
- Records a provider stored before it partitioned by Organization carry no Organization. How they are treated is the provider's to state and AIHUB does not migrate them.
- Sandbox Speaking results stored before the separate Organization value shipped cannot be read or aggregated afterwards. Provider-side deletion for AI Speaking has to cover both values.
- A new AI service that stores or caches anything per user is not integrated until its contract names how it scopes by the pair and the evidence is recorded.

## Writing v3 evidence update (2026-12-21)

Writing's response on [#1456](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456)
states that grading data is keyed by `(organization_id, user_id)` and deleted
by that pair. It also says cross-Organization session lookups currently return
`403 forbidden`, which conflicts with Decision 3; the provider must change this
to not-found and supply a scrubbed live capture. Its `llm_usage_logs` table has
no `organization_id` and the described `user_id` plus service-key scope does
not yet prove pair isolation or deletion. These gaps keep provider isolation
unverified; the accepted decision above is unchanged.

## Writing evidence update (2027-01-02)

Writing's [2027-01-01 reply](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8286651029) closes the `403` gap and supplies the
evidence behind the amendment to decision 3. The current record of what is
proven, and for which revision, is section 6 of the
[Writing v3 contract](../contracts/ai-services/ai-writing-grading-v3.md). The
pair-scoped `session_id` and the 60-second Progress deadline were not in
Production on that date, and evidence for a version that is not deployed does
not count, so #1456 stays open.

Later the same day the provider released both and
[supplied](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8304906215) a
Production capture for `GET /progress-insights`: a second Organization with the
same End-User ID gets `200 NO_DATA`, as decision 3 allows for an aggregate. It
then [supplied](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8309617263)
the Production check of one `session_id` used by two Organizations with the same
End-User ID: each gets its own session, as decision 3 allows for a caller-chosen
ID. The isolation evidence for Writing is complete. #1456 stays open for Writing
only for release follow-ups that the provider answers privately.

## Speaking evidence update (2027-01-02)

AI Speaking's [2027-01-01 reply](https://github.com/AiHub-Ecosystem/aihub-be/issues/1456#issuecomment-8287435987) names the Production commit its
isolation statement covers and supplies a Production capture in which a second
Organization with the same End-User ID gets not-found, as decision 3 requires.
Section 5 of the [Speaking v2.4 contract](../contracts/ai-services/ai-speaking-grading-v2.4.md)
is the current record. On 2027-01-02 the provider extended the statement to the
revision then in Production and answered for caches and analytics. One gap
against decision 3 remains: an internal teacher-review tool at the provider
reads results across Organizations. Partner credentials cannot call it, but it
is not scoped by the pair, so #1456 stays open for Speaking too.
