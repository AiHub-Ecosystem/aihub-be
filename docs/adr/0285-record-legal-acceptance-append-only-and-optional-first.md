# ADR-0285: Record Legal Acceptance append-only and optional-first

- Status: Accepted; implementation pending (#737)
- Date: 2026-12-26
- Related issues: [#737](https://github.com/AiHub-Ecosystem/aihub-be/issues/737), [#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380), [#649](https://github.com/AiHub-Ecosystem/aihub-be/issues/649)
- Related ADRs: [ADR-0041](0041-self-serve-organization-creation-boundary.md), [ADR-0123](0123-pending-registration-is-replaced-and-verification-reenters-its-password.md), [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md), [ADR-0209](0209-user-account-closure.md), [ADR-0232](0232-business-module-layout-by-feature-count.md)

## Context

Registration and Self-serve Organization creation currently record no evidence of which Terms of Service or Privacy Policy version an **AIHUB User Account** accepted, or when. Issue [#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380) tracks legal wording with counsel separately.

Two existing constraints shape this design:

- `/v1` (`1.33.1`) and `/v2` (`2.38.0`) share handlers and closed request schemas via `compatibleRoutePaths` for `auth.register`, `organizations.create`, and `me.profile.read`. Under [ADR-0127](0127-public-api-uri-major-versioning.md), making a new request field required on either supported major is a breaking change.
- Under [ADR-0209](0209-user-account-closure.md), closed `user_accounts` rows remain in place with an anonymized placeholder username (`closed~…`), and append-only evidence tables (`user_account_status_audits`, `user_avatar_audits`, `organization_audit_events`) enforce `ON DELETE RESTRICT`.

## Decision

1. **Dedicated append-only `legal_acceptances` table.**
   Store one row per accepted **Legal Document Kind** per act:
   - `id text PRIMARY KEY CHECK (id ~ '^lac_[0-9A-HJKMNP-TV-Z]{26}$')`
   - `user_account_id text NOT NULL REFERENCES user_accounts(id) ON DELETE RESTRICT ON UPDATE NO ACTION`
   - `organization_id text NULL REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE NO ACTION`
   - `scope text NOT NULL CHECK (scope IN ('account', 'organization'))`
   - `document_kind text NOT NULL CHECK (document_kind IN ('terms_of_service', 'privacy_policy'))`
   - `document_version text NOT NULL CHECK (document_version ~ '^[A-Za-z0-9._-]{1,64}$')`
   - `accepted_at timestamptz(6) NOT NULL`
   - Invariant `CHECK`: `(scope = 'account' AND organization_id IS NULL) OR (scope = 'organization' AND organization_id IS NOT NULL AND document_kind = 'terms_of_service')`.
   - `BEFORE UPDATE OR DELETE` trigger rejects mutation, matching `user_account_status_audits` and `user_avatar_audits`.
   - Indexes: `(user_account_id, scope, document_kind, accepted_at DESC, id DESC)` and partial `(organization_id, accepted_at DESC, id DESC) WHERE organization_id IS NOT NULL`.
   - Record an RLS exemption: `account`-scoped rows belong to no Organization and `#737` exposes no Organization-scoped read route. Do not store registration acceptance in `organization_audit_events` (`organization_id` there is `NOT NULL`, and `organization.created` already records creation).

2. **No personal metadata; retain across account closure.**
   Do not store IP address, User-Agent, email, or username on `legal_acceptances`. Rows survive `#649` closure because `user_accounts` is anonymized in place and `user_account_id` no longer resolves to a person. Tentative retention in `docs/privacy/personal-data-inventory.md` is 24 months after closure or supersession, pending counsel confirmation in `#380`. No prune job ships in `#737`.

3. **Optional-first API contract on `/v1` and `/v2`.**
   Preserve [ADR-0127](0127-public-api-uri-major-versioning.md) compatibility and safe N-1 rollback:
   - `POST /v1|v2/auth/register` adds optional `legal_acceptance: { terms_of_service_version, privacy_policy_version }`. When supplied and matching current versions, write two `account`-scoped rows inside the registration transaction.
   - `POST /v1|v2/organizations` adds optional `terms_of_service_version` so accepting Terms on behalf of a new Organization is explicit rather than inferred from account signup. When supplied and matching, write one `organization`-scoped `terms_of_service` row inside the creation transaction. Include `terms_of_service_version` in the idempotency `requestBody` only when supplied so legacy `{ name }`-only retries do not hit `IDEMPOTENCY_CONFLICT`; keep the response body unchanged and write no duplicate row on completed replay.
   - When supplied versions do not match the deployment's current **Legal Document Versions**, reject with `409 LEGAL_ACCEPTANCE_REQUIRED` (`retryable: false`). On registration, run this check immediately after schema validation and before `registrationAttempts.count`, rate-limit spend, Argon2 hashing, and DB lookup.
   - When omitted, temporarily accept the request without writing rows and increment a bounded counter per route. Requiring the fields when omitted waits for a follow-up after Customer Web sends them (either a new ADR exception or a future major).

4. **Non-blocking version-change signal and self-service re-acceptance.**
   - `GET /v1|v2/me` adds `legal_acceptance: { current, accepted, requires_acceptance }`. `accepted.<kind>` reflects the newest `account`-scoped row (`accepted_at DESC, id DESC`). `requires_acceptance` is `true` if either kind lacks an `account`-scoped row matching the current configured version; rolling back to a previously accepted version does not re-prompt. Pre-`#737` accounts are not backfilled (`accepted: null`, `requires_acceptance: true`). Ongoing authenticated requests and API keys are not blocked.
   - `POST /v1|v2/me/legal-acceptances` (Bearer via `UserAccessJwtGuard`, `Cache-Control: no-store`, shared Bearer rate limit) accepts `{ terms_of_service_version?, privacy_policy_version? }` with at least one field. Version validation is atomic: any mismatch rejects the entire call with `409 LEGAL_ACCEPTANCE_REQUIRED` and writes nothing. Under `SELECT ... FROM user_accounts WHERE id = $1 FOR UPDATE` (returning `401 AUTH_USER_ACCESS_TOKEN_INVALID` if no longer `active`), skip inserting when an `account`-scoped row for `(document_kind, current_version)` already exists, preserving the first `accepted_at`.

5. **Pending re-registration and suppression.**
   Re-registering a `pending_verification` email with matching versions appends new `account`-scoped rows because the registrant may differ from the prior attempt. On the `#932` early-return path (`!recipientAllowed && pendingId !== undefined`, returning `suppressed` without modifying the pending account), insert no `legal_acceptances` rows. Brand-new accounts whose email is suppressed still write both rows in their creation transaction.

   The [ADR-0123](0123-pending-registration-is-replaced-and-verification-reenters-its-password.md) expiry sweep skips a pending account that holds any `legal_acceptances` row and reports it in `retained`, as it does for a Membership. The `ON DELETE RESTRICT` foreign key and the append-only trigger would otherwise fail the sweep's single delete statement for the whole batch.

6. **Deployment configuration.**
   Add non-secret `AIHUB_TERMS_VERSION` and `AIHUB_PRIVACY_POLICY_VERSION` matching `^[A-Za-z0-9._-]{1,64}$`. Both are required and fail boot when missing or invalid in `production` and `staging` (must be set in `.env.production` and Compose before deploying); `development` and `test` default to `2026-01-01-dev`.

7. **Module ownership.**
   Auth owns the `legal-acceptance` capability and exports the shared insert helper/seam through `auth/public/`. `PostgresOrganizationCreationRepository` writes the `organization`-scoped row inside the Organization creation transaction through that seam, preserving [ADR-0041](0041-self-serve-organization-creation-boundary.md) atomicity and `no-identity-cross-feature-internal-import`.

## Considered Options

- **Enforce required fields immediately on `/v1` and `/v2`:** rejected for the initial slice because it breaks ADR-0127 and existing callers before Customer Web ships the fields.
- **Open `/v3` immediately for this change:** rejected due to disproportionate surface duplication.
- **Block authenticated Bearer routes on policy version changes:** rejected for `#737` to avoid cutting off active users and workflows before `#380` settles legal copy; revisit if counsel requires hard blocking.
- **Store IP address and User-Agent:** rejected to avoid expanding personal data exposure and `#649` erasure obligations beyond opaque account/organization identifiers.
- **Backfill existing accounts as accepted:** rejected because no acceptance event ever occurred.

## Consequences

- A registration that recorded Legal Acceptance and is never verified no longer expires after seven days: the account keeps its email, username, and password hash, and both names stay reserved. Registering again with the same email still replaces it (ADR-0123), and an operator can still close it (ADR-0209); nothing ends it on a schedule, so the number grows as clients send the fields. The sweep's `retained` count shows it. Whether to anonymize these accounts instead belongs with the retention question in [#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380).
- `#737`'s initial pull request leaves the "reject omitted acceptance on registration" half of AC #2 to a follow-up once Customer Web sends the fields; the mismatch refusal (`409 LEGAL_ACCEPTANCE_REQUIRED`) ships immediately.
- OpenAPI minor versions bump (`1.33.1` → `1.34.0`, `2.38.0` → `2.39.0`) alongside `CHANGELOG.md`, `docs/integration-guide.md`, and `docs/privacy/personal-data-inventory.md`.
- Production and Sandbox deployments must configure `AIHUB_TERMS_VERSION` and `AIHUB_PRIVACY_POLICY_VERSION` before rolling out this release.
- A linked `AiHub-Frontend` follow-up issue is needed so Customer Web sends the fields on signup/org-create and renders the re-acceptance prompt backed by `GET /me` and `POST /me/legal-acceptances`.
