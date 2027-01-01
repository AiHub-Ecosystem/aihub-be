# AIHUB Customer Integration Guide

For engineers connecting a backend to the AIHUB API. It covers the parts an
OpenAPI document cannot express: who holds which credential, how to identify
your end users (plainly or with signed assertions), and how to handle retries,
timeouts, and errors.

The complete interactive API reference is available at `/docs/reference` in the
Customer Web after you sign in with an active AIHUB User Account. You can
download the latest OpenAPI document and each supported major there. The
Customer Web keeps the User Access JWT on its server; Organization Membership
is not required. Direct API-host requests to `GET /docs`, `GET /openapi.json`,
and `GET /openapi/vN.json` require that JWT in the Bearer authorization header.
The Customer Web integration guide and its curated product and endpoint pages
remain public.

OpenAPI document responses use `Cache-Control: no-store`, including authentication
errors and conditional responses. AIHUB builds and serializes each supported
major once per process; `/openapi.json` shares the newest major's representation.
Successful reads include a weak `ETag` and `Vary: Accept-Encoding`. A matching
`If-None-Match` (or `*`) returns a bodyless `304` only after authentication,
active-account and revocation checks, route validation, and the Bearer Request
Rate Limit. The validator does not authorize storing the response. These
documentation endpoints are outside the versioned OpenAPI `paths` contract.

The latest Public API Major is `/v2`. The API Reference selector lists every
supported major; some operations remain available on `/v1` while others use
`/v2`. Read the [Public API changelog](../CHANGELOG.md) for customer-visible
changes by contract version.

## Contents

- [Sandbox quickstart](#sandbox-quickstart)
- [Compatibility promise](#compatibility-promise)
- [AIHUB account login through the Customer Web BFF](#aihub-account-login-through-the-customer-web-bff)
- [AIHUB account registration and email verification](#aihub-account-registration-and-email-verification)
- [1. How the pieces fit](#1-how-the-pieces-fit)
- [1a. Quick start: identify users without signing](#1a-quick-start-identify-users-without-signing)
- [2. Before your first call](#2-before-your-first-call)
- [3. Optional: verify end users with a Signed User Assertion](#3-optional-verify-end-users-with-a-signed-user-assertion)
- [3a. Demo sandbox: testing without a signing key](#3a-demo-sandbox-testing-without-a-signing-key)
- [3b. Customer Sandbox Environment](#3b-customer-sandbox-environment)
- [3c. Account Avatar (Customer Web)](#3c-account-avatar-customer-web)
- [3d. Writing Task 1 chart uploads](#3d-writing-task-1-chart-uploads)
- [4. Endpoints](#4-endpoints)
- [Embedded Writing practice](#embedded-writing-practice)
  - [Writing embed quick start](#writing-embed-quick-start)
  - [Advanced: postMessage relay mode](#advanced-postmessage-relay-mode)
- [5. The response envelope](#5-the-response-envelope)
- [6. Idempotency](#6-idempotency)
- [7. Timeouts and cancellation](#7-timeouts-and-cancellation)
- [8. Errors](#8-errors)
- [9. Integration checklist](#9-integration-checklist)
- [10. Getting help](#10-getting-help)
- [Public API versioning and migration](#public-api-versioning-and-migration)
- [Deprecation headers](#deprecation-headers)
- [Grading behavior changes](#grading-behavior-changes)

## Sandbox quickstart

Use a Customer Sandbox API key with `writing.grade` to try Writing or
`speaking.grade` to try Speaking. A key with both scopes can run both examples.
Every call uses the base URL `https://api.aihubproduction.com`, and
[the key selects the environment](#one-base-url-for-sandbox-and-production). Test
with a Sandbox key only: **a Production key always runs in Production and uses
your Production quota**, even when you meant to test.
The examples supply `X-User-Identity: student_456` for Organizations with no
active Identity Configuration. If your Organization has enabled verification,
follow the [Signed User Assertion guide](#3-optional-verify-end-users-with-a-signed-user-assertion).

In Bash with `curl` available, enter your Sandbox API key at the prompt.

```bash
read -r -s -p 'Sandbox API key: ' SANDBOX_API_KEY
printf '\n'
```

### Try Writing Task 2

With `uuidgen` installed, generate a key for this submission.

```bash
IDEMPOTENCY_KEY=$(uuidgen)
```

Send the sample essay.

```bash
curl -sS --max-time 160 -X POST 'https://api.aihubproduction.com/v2/ielts/writing/task2/grade' \
  -H "X-API-Key: $SANDBOX_API_KEY" \
  -H 'X-User-Identity: student_456' \
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "question": "With the rise of online learning platforms, some argue that traditional classroom education is becoming obsolete. To what extent do you agree or disagree?",
    "topic": "education",
    "essay": "The proliferation of online learning platforms has led some observers to claim that conventional classroom instruction is no longer relevant. While I acknowledge the considerable advantages of digital education, I disagree that it renders traditional teaching obsolete."
  }'
```

A successful response is `200 OK` and contains the grading result in `data`.
To retry the same submission, rerun the `curl` block in the same shell with the
same body, User ID, and `IDEMPOTENCY_KEY`. For a new submission, generate a new
`IDEMPOTENCY_KEY` with `uuidgen` before running `curl` again. When integrating
your application, replace the sample User ID with a stable ID from your system.

### Try Speaking question grading

Run this block from a scratch directory. It saves the published sample answer
as `aihub-speaking-sample.webm` and submits it with the matching Part 1 prompt.

```bash
curl -fsS --max-time 30 -o aihub-speaking-sample.webm \
  'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm' &&
curl -sS --max-time 330 -X POST 'https://api.aihubproduction.com/v2/ielts/speaking/questions/grade' \
  -H "X-API-Key: $SANDBOX_API_KEY" \
  -H 'X-User-Identity: student_456' \
  -F 'audio=@aihub-speaking-sample.webm;type=audio/webm' \
  -F 'part=1' \
  -F 'question_id=p1_do-you-enjoy-living-in-your-city-or-hometown' \
  -F 'prompt_text=Do you enjoy living in your city or hometown?' \
  -F 'test_type=practice'
```

A successful response is `200 OK`. Use `data.meta.response_id` to
[read the stored result](#moving-speaking-from-v1-to-v2) with the same API key
and User ID. Each repeat of the grading `POST` starts a separate attempt and
can consume another Sandbox allowance unit.

### Identity across the Public API

Use the route's credentials in the API Reference. The sample ID applies to all
user-scoped routes in Sandbox when your Organization uses Declared User IDs.

| Routes                                                                                                                                                                             | What to send                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Writing grading and exercises](#4-endpoints) and [chart uploads](#3d-writing-task-1-chart-uploads)                                                                                | Send the API key with the route's required scope. On [eligible Production start requests](#starting-a-flow-with-an-aihub-generated-id), AIHUB can assign the User ID. Keep that ID across chart upload and grading.               |
| [Speaking grading and stored results](#moving-speaking-from-v1-to-v2), [grading jobs](#async-speaking-grading-jobs), and [audio upload endpoints](#retaining-a-speaking-recording) | Send the API key with `speaking.grade`. On [eligible Production start requests](#starting-a-flow-with-an-aihub-generated-id), AIHUB can assign the User ID. Keep the same Organization, User ID, and environment for later steps. |
| Public question catalogs                                                                                                                                                           | Call the route directly. These endpoints require neither an API key nor `X-User-Identity`.                                                                                                                                        |
| IELTS Practice Content lists                                                                                                                                                       | Send an Organization API key with `practice.read`, `writing.grade`, `speaking.grade`, or `writing.exercise`. No `X-User-Identity` is needed.                                                                                      |
| Account, Organization, and Customer Web routes                                                                                                                                     | Follow the route's auth requirements, such as a Bearer token for Organization management. These routes do not consume `X-User-Identity`.                                                                                          |
| Sandbox demo key validation and assertion minting                                                                                                                                  | Follow the endpoint-specific credentials in the API Reference. These endpoints do not consume `X-User-Identity`.                                                                                                                  |

### IELTS Practice Content lists and test details

The following list routes use the Organization bound to `X-API-Key`:

- `GET /v2/ielts/writing/task1/templates`
- `GET /v2/ielts/writing/task2/templates`
- `GET /v2/ielts/speaking/library`
- `GET /v2/ielts/listening/tests`
- `GET /v2/ielts/reading/tests`

Use a key with `practice.read`, `writing.grade`, `speaking.grade`, or
`writing.exercise`. The caller's key is consumed at AIHUB; the request to the
Legacy Content Backend uses AIHUB's internal credential. Each call returns one
uniformly random item, or an empty array if the upstream bank is empty, with
`next_cursor` always `null`. Calls are independent, so repeats are possible and
these routes cannot be traversed to retrieve the full bank. `limit` and `cursor`
are still accepted and validated (a positive decimal integer `limit`, a
non-empty `cursor`, and no undeclared parameters, or `400 INVALID_REQUEST`), and
their values are ignored: `limit=500` and any non-empty `cursor` are accepted.
Practice Content responses carry `Cache-Control: no-store`. All list and detail
routes share a budget of 120 requests per 60 seconds per Organization. Do not
store AIHUB responses in a browser or shared HTTP cache, and do not treat a list
response as a cacheable full bank; if your application needs to keep the
selected item for an active session, store that item on your own server.

For example:

```bash
curl -sS 'https://api.aihubproduction.com/v2/ielts/speaking/library' \
  -H "X-API-Key: $AIHUB_API_KEY"
```

Open a full Listening or Reading test using the `id` returned by its list:

- `GET /v2/ielts/listening/tests/{id}`
- `GET /v2/ielts/reading/tests/{id}`

Both return `{ "data": { "test": { ... } }, "meta": { "request_id": "..." } }`.
The id must be a decimal integer from 1 to 2147483647, without a sign or leading
zeros. An invalid id returns `400 INVALID_REQUEST`; an absent test returns
`404 NOT_FOUND`. An upstream id or test type that does not match the requested
full test returns `502 AI_SERVICE_CONTRACT_VIOLATION`.

Listening returns `audios` as an array of `{ id, url, duration_ms, intro_end_ms,
mime_type }`. Each `parts[].audio_id` references an audio entry. Reading returns
question groups and an embedded `parts[].passage` wherever one is stored; a
part without a stored passage omits that field. Reading `topic` and
`thumbnail_url` are optional. Audio and image URLs remain permanent upstream
`s3.wispace.app` URLs; AIHUB does not proxy media.

**Sanitize before rendering:** question-group `instruction` and optional
`content`, and passage `paragraphs[].html`, are unsanitized HTML. Gap content
uses `{{q_N}}` placeholders, such as `{{q_1}}`, for question numbers. The consumer
must sanitize this markup before rendering it, including after inserting gap
controls. Option `key` values are labels, not correct answers. Detail responses
publish an allowlist of fields and do not publish answer keys, explanations,
transcripts, per-user attempt counts, or upstream test references and passage
foreign keys. Cache details on your own server according to your own freshness
policy; do not store AIHUB responses in a browser or shared HTTP cache.

## Compatibility promise

The URI major version applies to the whole Public API Contract. AIHUB currently
supports `/v1` and `/v2`; each operation appears in the contracts where it is
available. Within a major, adding a public route or response field is additive
when existing fields keep their meaning and type. Adding an optional request
field is compatible when existing callers can omit it. AIHUB documents a new
optional request field for client use only after the deployed release and its
normal rollback target both accept it. Request bodies continue to reject
unknown fields.

Clients must ignore response fields they do not recognize and must not reject a
response only because it contains an extra field.

Clients using a JSON deserializer should configure it to ignore unknown object
properties. In Java with Jackson, also give open enum values a fallback:

```java
ObjectMapper mapper = new ObjectMapper()
    .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
    .enable(DeserializationFeature.READ_UNKNOWN_ENUM_VALUES_USING_DEFAULT_VALUE);
```

Mark the fallback enum constant with `@JsonEnumDefaultValue`. In other
languages, use the equivalent lenient response-field handling and represent
open enums with an unknown-value case. Every `switch` over `error.code` or an
open enum needs a default branch.

Within a supported major, AIHUB may add response headers without changing the
meaning of existing headers. Clients must ignore headers they do not recognize;
an unfamiliar response header alone must not make an otherwise valid response
fail.

Response enum values are closed unless their OpenAPI schema has
`x-extensible-enum`. AIHUB may add values to `error.code` and Organization Audit
event `action`; clients must handle unknown values with fallback logic. For an
unknown error code, fall back to HTTP status and `error.retryable`. For an
unknown Audit action, use generic handling rather than failing the event page.
Marking a previously closed response enum as extensible is itself breaking;
clients need that change announced before AIHUB sends a new value. Each new
error code and value added to an open enum is an additive change and appears
under `Added` in the dated `CHANGELOG.md` entry for its release.

Removing or renaming a route, existing field, or error code; making a request
field required; narrowing accepted request values; changing an existing field's
type or meaning; removing a response enum value; or adding a value to a closed
response enum is breaking and may require customer changes.

AIHUB introduces a new URI major only for a breaking contract change. A
compatible release stays on the current major; it does not create a duplicate
major with the same contract.

A change to how grading behaves is not a contract change. When a model, prompt,
or rubric behind an operation changes so that the same input can receive a
different band, the contract, its version, and its changelog stay as they are.
AIHUB announces the change in the [grading changes log](grading-changes.md);
see [Grading behavior changes](#grading-behavior-changes).

AIHUB sets a baseline Content-Security-Policy, X-Frame-Options: DENY,
X-Content-Type-Options: nosniff, and Referrer-Policy: no-referrer on every
response.

Choose the identity mode saved for your Organization. In declared mode,
[eligible Production requests can omit the identity header](#starting-a-flow-with-an-aihub-generated-id).

| Mode                  | When it applies                            | Value in `X-User-Identity`               | JWKS needed?                                      |
| --------------------- | ------------------------------------------ | ---------------------------------------- | ------------------------------------------------- |
| Declared User ID      | No active identity configuration           | Your stable user ID as plain text        | No                                                |
| Signed User Assertion | An owner has enabled identity verification | A short-lived JWT signed by your backend | Yes: configure a JWKS URL or public JWKS document |

Start with section 1a if you do not need signed verification. Read section 3
only when you choose Signed User Assertions. Section 2 explains the shared
onboarding steps and the optional signed-mode setup. Customer Sandbox is a
separate environment with its own key and allowance for Writing and Speaking.
See section 3b.

---

## AIHUB account login through the Customer Web BFF

The Customer Web browser does not call AIHUB login directly. Its BFF sends
`POST /v1/auth/web-sessions` with the Customer Web client secret header and the
user's email and password. A `201` response contains the Web Session token for
the BFF to store in its host-only, HttpOnly cookie. If the password is correct
and the account has TOTP enabled, AIHUB instead answers `202` with
`{"data":{"status":"MFA_REQUIRED"}}` and issues no session token. The BFF
then submits the same email and password plus `mfa_code`, containing either a
six-digit TOTP code or an unused recovery code.

There is no server-side login challenge: the browser keeps the password only in
transient form memory while the user enters the second factor, and clears it on
success, cancellation, or form reset. Do not place it in local/session storage,
URLs, telemetry, or logs. Both responses are `no-store`; a page reload starts a
new login attempt.

After five failed proofs for one caller IP and email in 15 minutes, or 20
failed proofs from one caller IP in five minutes, AIHUB returns
`429 RATE_LIMITED` before checking another password or second factor. The
response includes `Retry-After` in whole seconds and `error.retry_after_ms` in
milliseconds; wait for the longer exhausted window before trying again.

Password verification and hashing use a bounded process-wide queue. If that
queue is full or your request waits too long, AIHUB returns retryable
`503 AUTH_ARGON2_CAPACITY` with `Retry-After` and `error.retry_after_ms`; wait
for that interval before retrying the password operation.

### Manage Recovery Codes

If the stored TOTP seed cannot be read, login (including Web Session creation),
enrollment confirmation, removal by TOTP, and Recovery Code regeneration return
`503 AUTH_MFA_UNAVAILABLE` with `error.retryable: true`, without consuming
credential failure limits. Account closure uses the same second-factor proof
and can return this code too. Do not repeatedly prompt for another TOTP in this
state. Offer an unused Recovery Code for sign-in; Recovery Codes are independent
of seed encryption and remain single-use. Removing the factor with a fresh
password from an authenticated session also needs no seed decryption.

Send a User Access JWT with `GET /v1/auth/mfa` to read your account's MFA
status. The response reports `enabled` and `recovery_codes_remaining`.
An enabled factor also returns `recovery_codes_version`, including when all
codes have been used.

To replace the set, send your current `password`, an unused six-digit TOTP
`code`, and the version as `recovery_codes_version` to
`POST /v1/auth/mfa/recovery-codes/regenerate`. Use the same Bearer boundary
and, for BFF calls, the same client secret and end-user IP forwarding as
other MFA operations. A `200` response returns eight new codes in
`data.recovery_codes`. Save them securely. The old set is invalid as soon
as the replacement commits, and existing sessions stay valid.

Both routes send `Cache-Control: no-store`. If the response is lost after the
commit, retrying the same request converges instead of answering the generic
credential failure:

- A retry of `POST /v1/auth/mfa/enrollment/confirm` finds the factor already
  enabled and answers `409 AUTH_MFA_ALREADY_ENABLED`. The codes shown by the
  lost response can never be shown again.
- A retry of `POST /v1/auth/mfa/recovery-codes/regenerate` that presents the
  TOTP step its own committed replacement consumed answers
  `409 AUTH_RECOVERY_CODES_ALREADY_REGENERATED`. A superseded version that
  presents any other step still answers `409 AUTH_RECOVERY_CODES_STALE` and
  changes nothing.

In both cases read `GET /v1/auth/mfa` for the current status, and start a new
replacement only after the user explicitly requests it with a fresh TOTP code.
AIHUB never re-displays a Recovery Code; the only path to a new set is a new
regeneration.

### Revoke one User Access JWT

An active account can revoke one User Access JWT without ending its Refresh or
Web Session. Send the target compact JWT in the body of
`POST /v1/auth/user-access-tokens/revoke` with a valid User Access JWT as the
Bearer credential:

```http
POST /v1/auth/user-access-tokens/revoke
Authorization: Bearer <caller-user-access-jwt>
Content-Type: application/json

{"token":"<target-user-access-jwt>"}
```

AIHUB returns a bodyless `204`; only the target token is revoked, and a repeat
also returns `204` while the caller remains authorized. The target may be the
current Bearer token: that action succeeds, then later requests using that JWT
receive the usual `401`. Invalid targets and tokens for another account share
the generic invalid-token `401`. A Postgres outage returns retryable
`503 DATABASE_UNAVAILABLE`. AIHUB stores only verified issuer and token-ID
claims, never the compact JWT. Do not put either JWT in a URL, browser storage,
telemetry, or logs.

### Change password and end other sessions

An authenticated user can change the AIHUB account password with
`POST /v1/auth/change-password`:

```http
POST /v1/auth/change-password
Authorization: Bearer <user-access-jwt>
Content-Type: application/json

{"current_password":"<current-password>","new_password":"<new-password>"}
```

The endpoint returns a bodyless `204` on success. It preserves the session used
for the request and revokes every other Refresh Token Family and Web Session.
Open password-reset links are consumed, and a security notification is queued
without including either password. A wrong current password returns the generic
authentication error and makes no change. Password policy, login-attempt limits,
and Argon2 capacity limits apply as they do during login.

Keep both passwords only in transient form memory; never place them in a URL,
storage, telemetry, or logs.

### Close the signed-in User Account

Customer Web calls `POST /v1/auth/close-account` from its BFF with
`X-AIHUB-Client-Secret`, the trusted `X-AIHUB-End-User-IP`, and
`Authorization: DPoP <user-access-jwt>` plus a matching `DPoP` proof header.
The JWT must come from a live Web Session. Send `current_password` in the JSON
body. When MFA is enabled, also send a TOTP or unused Recovery Code in
`mfa_code`. Keep these proofs in transient form memory.

- `204` confirms Account closure, revocation of every session, and erasure
  of identity data and public Avatar data at the origin.
- `202` confirms Account closure and revocation of every session. Operations
  handles unfinished Account erasure. Both success responses have empty
  bodies and AIHUB queues a confirmation email.
- `409 AUTH_ACCOUNT_CLOSURE_SOLE_OWNER` includes an
  `error.details.organizations` array with a public `id` and `name` per
  blocking Organization. Ownership must be transferred first. Contact
  support if a blocking Organization is suspended.
- Incorrect proof returns `401 AUTH_CREDENTIALS_INVALID`. Closure proof
  failures are limited to five per account per 15 minutes and 20 per
  trusted IP group per five minutes. The next attempt returns `429` with
  `Retry-After`.

Clear the Customer Web session cookie on either success response. If no
response arrives, tell the person that closure could not be confirmed and
check the Web Session. Clear the cookie if the session is invalid. An
invalid session alone does not establish closure.

### Erase a customer End-User

Active owners and admins of an active Organization can start and follow erasure
of one `(organization_id, end_user_id)` subject through the Console-session
routes (Bearer User Access JWT, never an API key; refused on the Sandbox host
with `403 ENVIRONMENT_NOT_ALLOWED`). These routes share the Bearer Request Rate
Limit (120 requests per 60 seconds per User Account) and are served on both
`/v2` and `/v1`:

- `POST /v2/organizations/{organization_id}/end-user-erasures` (compatible
  `/v1/organizations/{organization_id}/end-user-erasures`) takes
  `{ "end_user_id": "...", "reference": "...", "acknowledge_permanent_deletion": true }`.
  Validate `end_user_id` as 1–256 visible ASCII characters with no spaces.
  `reference` is a trimmed 1–500 character support or customer reference with
  no control characters. The route returns `202` with
  `{ "data": { "operation_id", "status", "created", "created_at" }, "meta": { "request_id" } }`.
  Repeating the call for an active subject returns the existing operation with
  `created: false` and creates no second workflow or audit event.
- `GET /v2/organizations/{organization_id}/end-user-erasures/{operation_id}`
  (compatible `/v1/organizations/{organization_id}/end-user-erasures/{operation_id}`)
  returns `200` with coarse workflow `status`, `created_at`, `updated_at`,
  `completed_at`, and `steps` (`{ "environment", "step", "status", "updated_at" }`).
  Another Organization's operation returns `404 NOT_FOUND`. Internal evidence,
  error codes, actor IDs, references, and End-User IDs are never returned.

The End-User ID travels only in the `POST` body — never in a URL, response,
log, error, or Organization audit event. A new workflow records an
`organization.end_user_erasure_started` Organization audit event with the
acting User Account and `operation_id` (and without the End-User ID) in the
same transaction.

Once started, **new requests for the fenced subject receive
`409 END_USER_ERASURE_IN_PROGRESS`** (`retryable: false`). **An erasure cannot
complete until AI Speaking has a deletion contract and the 30-day log retention
has passed.** Resuming and abandoning an erasure remain Operator-only commands.

## AIHUB account registration and email verification

Registration may include `legal_acceptance` with the current
`terms_of_service_version` and `privacy_policy_version`. A Self-serve
Organization request may include `terms_of_service_version`. These fields are
optional during the initial rollout; a supplied stale version returns `409
LEGAL_ACCEPTANCE_REQUIRED`. `GET /v1/me` and `/v2/me` expose current versions,
the latest account-scoped accepted version for each document, and
`requires_acceptance`. Signed-in users can accept one or both current versions
with `POST /v1/me/legal-acceptances` or `/v2/me/legal-acceptances`.
An empty request body is refused with `400 INVALID_REQUEST`. Repeating an
acceptance for the same document version is idempotent and preserves the
original `accepted_at`. If configuration rolls back to a previously accepted
version, `requires_acceptance` remains `false` because acceptance history is
append-only and status checks for the current version's existence.

`POST /v1/auth/register` creates an AIHUB User Account that stays pending until
its email is verified, and sends a verification link to that address.

- **Registering again before verifying replaces the pending registration.** A
  registration for an email whose account is still pending takes the new
  username and password, makes every earlier verification link unusable, and
  sends a new one. The answer is the same `201` a new email gets. Only an email
  whose account is already active, or a username another account holds,
  answers `409 AUTH_IDENTITY_UNAVAILABLE`. That difference is deliberate: this
  endpoint confirms that an address already has an AIHUB account, while login,
  password recovery, and verification resend do not. Do not build a flow that
  depends on registration hiding it ([ADR-0178](adr/0178-registration-may-confirm-an-active-account.md)).
  One limit: an address can receive at
  most nine authentication emails a day. When that ceiling is full, a
  registration answers `email_delivery_status: "suppressed"` and guarantees
  nothing was sent — for an email that already has a pending registration this
  also means nothing was replaced: the earlier username, password and
  verification link all stay exactly as they were, and the last delivered link
  keeps working.
- **A registration that is never verified expires after seven days.** Its email
  and username become free to register again.
- **An email address has one form.** The local part must be ASCII (letters,
  digits, and the usual atom characters, with single dots between them), and the
  domain is stored in its ASCII (punycode) form, so `user@bücher.de` and
  `user@xn--bcher-kva.de` are the same address. A domain label that mixes scripts
  (a Cyrillic letter among Latin ones), a non-ASCII local part, and a numeric
  top-level domain answer `400 INVALID_REQUEST`, like any other malformed
  address, on registration, login, resend, password recovery, and invitation.

The link's token is verified either by the browser through
`POST /v1/auth/verify-email`, or by the Customer Web BFF through
`POST /v1/auth/web-sessions/verification`. Both take the same optional field:

- `password`: the password chosen in the registration the link belongs to.
  AIHUB is introducing a rule that a verification link needs it, so that the
  person who owns the mailbox activates an account only with a password they
  chose or know. A link issued while the rule is on is refused without it.
  Until then, links verify without a password, and a password you send must
  still match.

A missing or wrong password answers `400 AUTH_VERIFICATION_PASSWORD_INVALID`.
The link stays usable: ask the user to check the password they registered with.
After five wrong passwords the link stops working, and the user registers again
with the same email to get a new one. A link that is unknown, already used,
replaced or expired answers `400 AUTH_VERIFICATION_TOKEN_INVALID` as before.
Collect the password on the page the link opens, keep it only in form memory,
and never put it in a URL, storage, telemetry or a log.

### When email delivery is backed up

`POST /v1/auth/register`, `POST /v1/auth/resend-verification`,
`POST /v1/auth/forgot-password` and
`POST /v1/organizations/{organization_id}/invitations` send a link that works
for a limited time: 24 hours for a verification or an invitation, one hour for a
password reset. AIHUB queues the email and sends it in the background. If the
queue is so far behind that a new email would very likely arrive after its link
expired, the route refuses the request instead of accepting it:

```json
{
  "error": {
    "code": "EMAIL_DELIVERY_BACKLOGGED",
    "message": "Email delivery is delayed; try again later",
    "retryable": true,
    "retry_after_ms": 300000
  }
}
```

The status is `503`, and `Retry-After` (whole seconds) repeats
`retry_after_ms`. AIHUB refuses once the oldest waiting email of that kind has
waited three quarters of the link's lifetime: 18 hours for a verification or an
invitation, 45 minutes for a password reset. Nothing is created by a refused
request, and it does not count against the route's rate limit, so retry it
after the wait with the same input. The wait is capped at 15 minutes; if the
queue is still behind, the next attempt is refused again.

Show the user a "try again later" message, not a failure of the address they
typed. The refusal depends only on the state of the queue, never on whether an
account exists for the email.

Each queued email is handed off once, under a stable delivery identifier.
If the provider's acknowledgement of that handoff is lost and the details
used to render the email change before the retry — the account address, an
Organization name, or the Customer Web address — the version already handed
off is the one the provider accepted, and the re-rendered version is not sent again. The
link in a credential email still carries the same one-time token; if it does
not work, use the existing resend or password-recovery flow to request a
fresh email.

## 1. How the pieces fit

AIHUB sits between your backend and the private AI services. Your end users
never talk to AIHUB directly.

```text
Your user  →  your app  →  YOUR BACKEND  →  AIHUB  →  AI service
                           ↑
                           API key lives here, and nowhere else
```

Grading uses these headers for Organization and learner identity.

| Header            | Answers                       | Who creates it                                                                       |
| ----------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| `X-API-Key`       | Which organization is calling | AIHUB issues it to you                                                               |
| `X-User-Identity` | Which learner is acting       | Your backend supplies the value, or AIHUB assigns it on eligible Production requests |

**The API key must stay on your server.** Embedding it in a mobile app, a
single-page app, or anything else a user can read hands your organization's
credential to that user. AIHUB has no way to detect this, and rate limits,
quotas, and usage attribution depend on the key.

Your learners sign in to _your_ product, however you already do it — password,
Google, SSO, or another provider. AIHUB also has accounts and sessions for its
Organization control plane, but grading does not use those to identify your
learners. For grading, send learner identity in `X-User-Identity`. In declared
mode, AIHUB can also assign the identity when you start an eligible Production
flow.

`X-User-Identity` has two forms when supplied. Your Organization's saved
identity configuration determines which form to send.

| Your organization                | `X-User-Identity` carries                                                      |
| -------------------------------- | ------------------------------------------------------------------------------ |
| No active identity configuration | A **Declared User ID**: your stable ID or an AIHUB-generated ID, as plain text |
| Active identity configuration    | A **Signed User Assertion**: a short-lived JWT you sign                        |

Without an active identity configuration, AIHUB treats the value as a Declared
User ID and does not need a JWKS. With an active configuration, AIHUB requires
a valid Signed User Assertion; a plain value is rejected with
`401 INVALID_USER_IDENTITY`. There is no fallback after signed verification is
enabled.

Each API key has a failure allowance for assertion verification: a 60-second
sliding window holding as many failed verifications as the Organization's
`rate_limit_rpm`. Every rejected assertion counts once, including one with a
known `kid` but an invalid signature, and the allowance is shared by every
process serving that key. Once it is spent, AIHUB answers
`429 RATE_LIMITED` with `retry_after_ms` before doing any further JWKS or
cryptographic work; a failure leaves the window 60 seconds after it happened,
so wait for the hint and retry. A valid assertion inside the allowance is
unaffected and returns its unit. If the shared counter is unavailable, the
request is refused with retryable `503 IDENTITY_PROVIDER_UNAVAILABLE` rather
than verified without a bound.

---

## 1a. Quick start: identify users without signing

A new Organization can grade as soon as it has an API key and the operation's
scope. If it has no active identity configuration, you can send your own
stable identifier for the end user in `X-User-Identity`. The
[Sandbox quickstart](#sandbox-quickstart) shows a complete request with a
sample ID.

Rules for a Declared User ID (the same rule applies to a signed assertion's
`sub`):

- 1-256 visible ASCII characters (`0x21`-`0x7E`), with no spaces.
- Compared exactly as sent: `Student@X.com` and `student@x.com` are two users.
  Send the same value for the same person every time.
- Prefer an opaque, stable id over an email address. AIHUB stores the value in
  usage records and forwards it to the AI services as-is, so an email address
  becomes personal data held by AIHUB.

**The trade-off.** AIHUB trusts a Declared User ID exactly as far as it trusts
your API key. Anyone holding the key can name any user in your Organization, so
usage attributed per user is only as reliable as your key handling. Other
Organizations are never affected: the Organization always comes from the API
key. Enable Signed User Assertions if you need AIHUB to verify that your
backend vouched for each user.

### Starting a flow with an AIHUB-generated ID

In Production, an Organization without an active identity configuration can
omit `X-User-Identity` on the start routes marked **Optional at start** in
[Endpoints](#4-endpoints). Send an API key with the operation's required scope
and an `Idempotency-Key` where the operation requires one. AIHUB returns the
assigned ID in the response header `X-User-Identity`.

Save that value and send it in `X-User-Identity` for later steps in the same
flow. For example, omit the header when creating a Speaking audio upload
intent, then send the returned ID when refreshing or completing the upload,
grading the retained recording, polling a grading job, or reading stored
results. Use the same ID from Writing chart upload creation through completion
and grading. Speaking JSON-by-URL grading can assign an ID for a catalogue
sample only.

A start request without an idempotency key gets a new random ID. To retry the
same idempotent submission when you omitted the header, omit it again and
reuse the same body and `Idempotency-Key`. AIHUB assigns the same ID for
that key on the same operation within the same Organization and environment.

Sandbox requires an identity on user-scoped requests. An Organization with
active identity verification must send a Signed User Assertion on every
user-scoped request.

---

## 2. Before your first call

### Onboarding lifecycle

AIHUB and your team complete these steps in order:

1. **Choose the capabilities and environment.** Decide which operations you
   need (`writing.grade`, `writing.exercise`, `speaking.grade`, or a combination) and whether you are setting
   up staging, production, or the separate Customer Sandbox in section 3b. Use a
   key authorized for that environment and scope.
2. **Create your Organization and API key.** Register an AIHUB account, then
   create your Organization through `POST /v1/organizations`. A new
   Organization receives every currently available capability, so no sales
   conversation or emailed request is needed. Create a key under
   `/v1/organizations/{organization_id}/api-keys`; the request body must name
   the environments the key may call in `allowed_environments`, and the key is
   shown only once, so save it in your server-side secret manager immediately.
   Keep each environment's key in its own secret entry. Inviting teammates and recovering
   access are self-serve too, so you only need an AIHUB administrator when
   you want commercial limits or an entitlement changed on an existing
   Organization.
3. **Choose an identity mode.** Declared User IDs need no identity
   configuration, issuer, signing key, or JWKS. To use Signed User Assertions,
   an active Organization owner configures the issuer and one public-key
   source, then your backend signs assertions with the corresponding private
   key. The configuration applies to the Organization in every environment;
   do not alternate issuer values between requests.
4. **Verify staging.** Make at least one successful request for each enabled
   operation with the staging key and base URL. Send a Declared User ID if the
   Organization has no active identity configuration; otherwise send a fresh
   Signed User Assertion. In signed mode, also check expected failures such as
   a missing or expired assertion, a wrong issuer, and an unknown `kid`.
5. **Move to production.** After staging works, use the production key and
   production base URL. Send the form of `X-User-Identity` that matches your
   Organization mode, or let AIHUB assign an ID on an eligible Production
   start request in declared mode. Use the key issued for that environment.

Onboarding is complete when the required Organization, scope, environment, and
API key are ready and your team has saved a successful staging `request_id` for
support. An identity configuration is required only if you chose Signed User
Assertions.

### Details to have ready

Registering an Organization and creating a key are self-serve, so nothing here
is sent to AIHUB by email. These are the values you supply to those endpoints.

| Item                        | Required for         | Rule                                                                                                            |
| --------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------- |
| Organization name           | Every integration    | Your display or legal name                                                                                      |
| Capabilities                | Every integration    | Granted automatically to a new Organization; ask an operator to change them on an existing one                  |
| Environment                 | Every integration    | Staging, production, or Sandbox; each uses its matching key                                                     |
| Issuer (`iss`)              | Signed mode only     | Exact string; it must match the assertion character for character                                               |
| JWKS source                 | Signed mode only     | Configure exactly one: a publicly reachable HTTPS URL on port 443, or a public JWKS document of at most 16 keys |
| Signing algorithm and `kid` | First signed request | Use a supported algorithm (`RS256` or `ES256`) and a `kid` identifying exactly one matching public key          |

For a new Organization, the name is the only field that is really yours to
choose. Signed User Assertion values:

```text
Identity mode: signed
Issuer: https://<your-domain>
JWKS URL: https://<your-domain>/.well-known/jwks.json
Current kid: <key-id>
Signing algorithm: RS256
```

Do not send API keys, signing private keys, or user passwords in an email,
ticket, request body, or source repository. Exchange credentials through the
agreed secure channel and store them in a secret manager.

### Configure Signed User Assertions (optional)

An active Organization owner can configure identity verification through the
Organization control-plane API. This uses an AIHUB User Access JWT, not the
Organization API key used for grading:

```http
PUT /v1/organizations/{organization_id}/identity-config
Authorization: Bearer <AIHUB_USER_ACCESS_TOKEN>
Content-Type: application/json
```

The request must include an `issuer` and `jwks_url`; the JWKS URL origin
(scheme, hostname, and port) must match the issuer origin. A remote URL must use
publicly reachable HTTPS on port 443: an explicit `:443` and an omitted port are
both accepted, and any other port is rejected as an unsafe URL before AIHUB
resolves DNS or makes a network connection. Inline `public_keys_jwks` can only
be provisioned by an AIHUB operator through the approved operator command. A
JWKS document may contain at most 16 public keys and at most 64 KiB when
fetched; a larger document is rejected whole, never truncated. The supported
algorithms are `RS256` and `ES256`; the default maximum assertion lifetime is
300 seconds and can be configured from 1 to 3,600 seconds. See
`/docs/reference` for the complete request schema and validation rules. Never send a
private key. This setting is saved once for the Organization; do not send
issuer or JWKS values as grading headers.

#### Avoid overwriting another owner's change

`PUT` replaces the whole configuration. When several owners may edit it, make
the write conditional so a change based on an older read is refused instead of
silently replacing a newer one:

1. `GET .../identity-config` returns an `ETag` header, such as `"7"`. Treat the
   value as opaque.
2. `PUT` it back in `If-Match`: `If-Match: "7"`. If the configuration has
   changed since, AIHUB answers `412 PRECONDITION_FAILED` and changes nothing.
   Read it again, merge your change, and resend with the new `ETag`.
3. To create the first configuration only when none exists, send
   `If-None-Match: *`. A `412` means someone created it first.

If a `PUT` answers retryable `503 IDENTITY_CONFIG_CACHE_UNAVAILABLE`, the
configuration may already be saved. Read it again with `GET`: an unconditional
write can simply be repeated to retry the cache purge, and so can a conditional
one that changed nothing, because an unchanged save keeps its revision. But a
conditional `PUT` that changed the configuration consumed its revision or
create-only condition, so resending it answers `412`. Merge your change into
the state you just read and retry with the `ETag` it returned.

A successful `PUT` returns the new `ETag`. The header is optional throughout
`/v1`, and without it the last write wins, as before; requiring it would be a
breaking change. Send one `If-Match` with one quoted value, or
`If-None-Match: *`, not both; any other form answers `400 INVALID_REQUEST`.

### What AIHUB gives you

- an organization id (`org_...`)
- an API key (`aihub_prod_...` or `aihub_sandbox_...`), shown **once** at creation
  time
- the base URL, `https://api.aihubproduction.com`
- the enabled capabilities, scopes, and environment binding for the key

**Declared mode:** your backend sends a stable user ID in `X-User-Identity`
or [lets AIHUB assign one on eligible Production requests](#starting-a-flow-with-an-aihub-generated-id).

**Signed mode:** configure an issuer and either a JWKS URL or the public JWKS
document through the control-plane API above. Only public keys leave your
infrastructure. AIHUB does not hold your Organization's private signing key,
so it cannot create assertions for your learners. The separate demo-only
Sandbox mint route creates assertions only for the dedicated demo Organization.
A JWKS URL lets you rotate keys without updating the saved document; with an
inline JWKS, update the saved configuration before signing with a new key.

### One base URL for Sandbox and Production

Send every request to `https://api.aihubproduction.com`. The start of the API key
selects the environment:

| API key             | Environment on `https://api.aihubproduction.com` |
| ------------------- | ------------------------------------------------ |
| `aihub_sandbox_...` | Sandbox                                          |
| `aihub_prod_...`    | Production                                       |
| `aihub_sk_...`      | Production                                       |
| No API key          | Production                                       |

- **A Production key always runs in Production**, uses Production quota, and can
  be billed. The URL does not protect you from using the wrong key, so give your
  test setup only a Sandbox key.
- Do not edit the start of a key. AIHUB checks the whole key and refuses an
  altered one.
- `aihub_sk_...` is an older key format that names no environment. If you use
  such a key for Sandbox, create an `aihub_sandbox_...` key and revoke the old
  one, or keep sending its Sandbox calls to
  `https://sandbox.aihubproduction.com`. On the shared base URL, an older key that
  allows only Sandbox is refused with `403 ENVIRONMENT_NOT_ALLOWED`.
- `https://sandbox.aihubproduction.com` still serves Sandbox, so existing
  integrations keep working. AIHUB will announce any retirement in advance.

### Staging and production rules

The API key determines the organization. A new key is restricted to one
environment, `production` or `sandbox`, specified in the required
`allowed_environments` array. There is no default environment. Legacy keys
can be restricted to more than one environment. The key selects between Sandbox
and Production as described above; no other request header does. Keep staging and
production credentials in separate secret-manager entries. If AIHUB gave you a
staging base URL, configure it alongside the staging key.

Identity configuration is Organization-owned and applies to all of that
Organization's environments. If using Signed User Assertions, use a compatible
issuer and key set across environments. Set the audience to `aihub` for
Production and `aihub:sandbox` for Sandbox; select it alongside the
environment-specific API key. Sandbox already accepts
`aihub:sandbox`, so deploy this audience change to Sandbox callers before the
server cutover. After the cutover, Sandbox rejects assertions with the old
`aihub` audience, while Production continues to accept only `aihub`. If your
environments cannot share one Organization-level identity configuration,
contact your AIHUB administrator before onboarding.

`DEMO_ASSERTION_ISSUER=https://demo.acme.edu`, `demo-private.pem`, and
`demo-jwks.json` belong only to the repository's local demo. They are not
production onboarding values and must never be copied into a customer
deployment.

### Storing the API key

It is shown once and stored only as a SHA-256 hash. AIHUB cannot recover it.
Keep it in your secret manager, never in source control. If it leaks, an active
Organization owner or admin can replace it without contacting AIHUB:

- `POST /v1/organizations/{organization_id}/api-keys/{api_key_id}/rotate`
  creates a replacement with the same name, scopes, and expiry and revokes the
  leaked key in one step, so there is no window in which both work. The new key
  is shown once in that response.
- `DELETE /v1/organizations/{organization_id}/api-keys/{api_key_id}` revokes the
  key and issues no replacement; create one with
  `POST /v1/organizations/{organization_id}/api-keys`.

Both routes take the signed-in user's Bearer User Access token, not an API key.
Prefer rotation: it replaces the key in one step, with no moment when the leaked
key still works and no replacement missing. Deploy the new key to your clients
right away; clients still sending the old key are refused.

Key responses also name who created the key and who last rotated it
(`created_by` and `last_rotated_by`, immutable usernames; `null` when nobody is
recorded), so a manager who left can have their keys reviewed. When a member is
disabled or demoted, the mutation response carries `handled_api_keys`: the
active keys they created or last rotated, ready to rotate or revoke.

---

## 3. Optional: verify end users with a Signed User Assertion

Use this section only if your Organization chooses signed identity
verification. JWKS and signed assertions are not required for grading in
Declared User ID mode (section 1a). A Signed User Assertion proves that your
backend's signing key, not merely your API key, vouched for the user. Once an
identity configuration is active, every user-scoped call must carry one.

An assertion is a short-lived JWT your backend signs immediately before
calling AIHUB. It is not a session token: do not cache it for long, and never
send it to a browser or mobile client.

A user id is only meaningful together with your Organization: two
Organizations may use the same `sub` for different people, and AIHUB keeps them
apart (see
[ADR-0140](adr/0140-tenant-identity-is-the-organization-and-end-user-id-pair.md)).

### Required claims

| Claim | Value                                                 | Notes                                       |
| ----- | ----------------------------------------------------- | ------------------------------------------- |
| `iss` | Your registered issuer                                | Must match exactly, character for character |
| `aud` | `"aihub"` in Production; `"aihub:sandbox"` in Sandbox | Selects the receiving environment           |
| `sub` | Your user's id                                        | 1-256 visible ASCII characters, no spaces   |
| `jti` | A fresh unique id                                     | One per assertion; a UUID is fine           |
| `iat` | Issued-at, seconds                                    | Must not be more than 60s in the future     |
| `exp` | Expiry, seconds                                       | Lifetime capped at 300s by default          |

Header must carry `alg` (`RS256` or `ES256`) and `kid` matching a key in your
JWKS.

`HS256` and `alg: none` are rejected. So is a `kid` that matches more than one
usable key in your JWKS.

### Node.js

Each sample needs the deployment environment, set to `"production"` or
`"sandbox"`. Node.js and Python take it as an argument; Java reads it from
`AIHUB_ENVIRONMENT`.

```js
import { SignJWT, importPKCS8 } from "jose";
import { randomUUID } from "node:crypto";

const privateKey = await importPKCS8(process.env.SIGNING_KEY_PEM, "RS256");

export async function mintAssertion(userId, environment) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "acme-2026-01" })
    .setIssuer("https://acme.edu")
    .setAudience(environment === "sandbox" ? "aihub:sandbox" : "aihub")
    .setSubject(userId)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}
```

### Python

```python
import time, uuid, jwt  # PyJWT

def mint_assertion(user_id: str, environment: str) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "iss": "https://acme.edu",
            "aud": "aihub:sandbox" if environment == "sandbox" else "aihub",
            "sub": user_id,
            "jti": str(uuid.uuid4()),
            "iat": now,
            "exp": now + 300,
        },
        PRIVATE_KEY_PEM,
        algorithm="RS256",
        headers={"kid": "acme-2026-01"},
    )
```

### Java

```java
// com.nimbusds:nimbus-jose-jwt
String environment = System.getenv("AIHUB_ENVIRONMENT");
var claims = new JWTClaimsSet.Builder()
    .issuer("https://acme.edu")
    .audience(environment.equals("sandbox") ? "aihub:sandbox" : "aihub")
    .subject(userId)
    .jwtID(UUID.randomUUID().toString())
    .issueTime(new Date())
    .expirationTime(new Date(System.currentTimeMillis() + 300_000))
    .build();

var jwt = new SignedJWT(
    new JWSHeader.Builder(JWSAlgorithm.RS256).keyID("acme-2026-01").build(),
    claims);
jwt.sign(new RSASSASigner(privateKey));
String assertion = jwt.serialize();
```

### Which calls need one

In signed mode, send a Signed User Assertion in `X-User-Identity` on every
[user-scoped route](#identity-across-the-public-api). Its `sub` claim gives
AIHUB the learner identity. In declared mode, see
[starting a flow with an AIHUB-generated ID](#starting-a-flow-with-an-aihub-generated-id).

### Rotating keys

1. Publish the new public key in your JWKS, alongside the old one. Keep
   signing with the old key. The document must stay within the 16-key maximum.
2. Keep both keys published until AIHUB has adopted the new key and every
   assertion signed with the old key has expired. A fixed wait is not proof
   that every AIHUB cache has refreshed; confirm adoption (for example, a
   successful request signed with the new `kid`) rather than relying on elapsed
   time alone.
3. Start signing with the new key.
4. Wait until every assertion signed with the old key has expired.
5. Remove the old public key from your JWKS.

This procedure applies when AIHUB reads your JWKS URL. No per-rotation approval
is needed, but publish the new key before signing with its `kid`. Inline JWKS
are operator-provisioned; ask an AIHUB operator to update the saved public JWKS
before step 3. AIHUB cannot discover a new key from an old saved document.

If AIHUB sees a `kid` it does not know, it refetches a configured JWKS URL once
— rate-limited to once every five minutes per organization. Keep both keys
published during the overlap window, and notify your integration contact if the
issuer, JWKS URL, algorithm, or rotation process itself changes.

#### How long AIHUB trusts a key

A successful fetch gives AIHUB one trust window for the keys it parsed. AIHUB
uses the keys as fresh for at most 15 minutes, and accepts them as
stale-but-usable for at most 24 hours total from the completion of that
successful fetch or parse. The 24 hours is one absolute deadline, not 15
minutes plus 24 hours. Jitter can shorten either boundary but never lengthen
it, and a failed refresh, cache read, retry, slow write, or clock rollback does
not start a new window.

Availability is not immediate revocation. If your source becomes unreachable,
a key you removed can still verify assertions until that absolute deadline. To
withdraw a key sooner, ask an AIHUB operator to replace the source with an
independently verified inline JWKS while the configuration stays active in
signed mode, or ask AIHUB to suspend the Organization when no trusted
replacement key set exists. Disabling or releasing the configuration is not
withdrawal: it switches the Organization to Declared User IDs.

The 16-key maximum counts the public keys in the document before key selection;
it is independent of the 64 KiB fetched-size ceiling. Keep rotation overlaps
within that maximum. AIHUB rejects the whole document above either bound rather
than truncating it or choosing the first keys.

---

## 3a. Demo sandbox: testing without a signing key

Everything in section 3 assumes you are the one signing. If you are exercising
AIHUB from a terminal or a test console rather than from your own backend,
the demo sandbox can sign for you.

**This is not how you integrate.** A customer with a backend signs assertions
from their own identity provider, exactly as described above, and never calls
this route. This route is for the dedicated demo Organization and its
server-held Sandbox API key. Customer Sandbox API keys use their own
Organization Identity Configuration and cannot call this mint route.

It runs only in Sandbox, so it needs an `aihub_sandbox_...` key on the shared base
URL. A request that reaches Production, with any other key or none, returns `404`
before API-key authentication. The mint
route is limited to 5 requests per minute per key. Its assertions use the
`aihub:sandbox` audience, which the identity verifier accepts only in Sandbox.
Customer assertions use the same environment-specific audiences, so a Sandbox
assertion is rejected by Production.

### Minting

```bash
curl -sS -X POST 'https://api.aihubproduction.com/v1/sandbox/assertions'   -H "X-API-Key: $SANDBOX_API_KEY"   -H 'Content-Type: application/json'   -d '{"user_id":"student_456"}'
```

```json
{
  "data": {
    "assertion": "eyJhbGciOiJSUzI1NiIsImtpZCI6InNhbmRib3gtMjAyNi0wOSJ9...",
    "user_id": "student_456",
    "expires_at": 1789610600
  },
  "meta": { "request_id": "req_01M2PE7DDP2B6SM85DY0ENPWMC" }
}
```

`user_id` is the only thing you choose. Issuer, audience, algorithm, key id,
organization, and lifetime are all decided server-side — a sandbox assertion
cannot be aimed at an organization you do not own, and Production will reject
it even if it is presented there. `expires_at` is seconds since the epoch;
sandbox assertions last an hour rather than the five minutes a production
tenant is capped at.

Only API keys belonging to the sandbox organization may mint. Every other key is
refused, and a deployment with no sandbox configured answers `404`.

### Using it

The assertion goes into `X-User-Identity` on a normal grading call with the same
Sandbox key:

```bash
ASSERTION=$(curl -sS -X POST 'https://api.aihubproduction.com/v1/sandbox/assertions'   -H "X-API-Key: $SANDBOX_API_KEY" -H 'Content-Type: application/json'   -d '{"user_id":"student_456"}' | python -c 'import json,sys; print(json.load(sys.stdin)["data"]["assertion"])')

curl -sS -X POST 'https://api.aihubproduction.com/v1/ielts/speaking/grading'   -H "X-API-Key: $SANDBOX_API_KEY"   -H "X-User-Identity: $ASSERTION"   -F 'audio=@/path/to/sample.wav'   -F 'part=1'   -F 'question_id=p1_do-you-enjoy-living-in-your-city-or-hometown'   -F 'prompt_text=Do you enjoy living in your city or hometown?'   -F 'test_type=Practice'
```

Note the path. Grading operations live under `/v1/ielts/...`, not `/v1/...`;
`/v1/speaking/grading` is a 404 and is a common first mistake. A method the route does not accept is a 404 too, with no `Allow` header; check the method against OpenAPI.

### Shared sandbox allowance

Sandbox requests reach the same AI services as production traffic and incur real
AI cost, but customers are not billed for Sandbox usage. Every AI dispatch,
including demo Speaking calls, shares a hard ceiling of 500 dispatches per UTC
month. Separately, each Organization gets a durable monthly dispatch allowance
applied across all of its keys, clients, and skills. A dispatch counts even if
the downstream call fails or times out. The Customer Sandbox
allowance and the shared ceiling are separate from production usage and quota.

Sandbox usage is recorded against the sandbox Environment. The request-count
ceiling bounds the number of AI calls; it is not a USD spending limit.

---

## 3b. Customer Sandbox Environment

Customer Sandbox supports live Writing and Speaking calls without using the
Organization's production quota or billing the customer. An active
Organization owner or admin creates a separate key restricted to the `sandbox`
Environment with the scopes needed for the routes being tested, such as
`writing.grade`, `writing.exercise`, or `speaking.grade`. A Sandbox key works
only in Sandbox.

Use the same base URL as Production, `https://api.aihubproduction.com`; the
`aihub_sandbox_...` key [selects Sandbox](#one-base-url-for-sandbox-and-production).
The request uses the same Organization Identity
Configuration as production: send a Declared User ID when no active
configuration exists, or a Signed User Assertion when it does. Customer
Organization keys cannot call `POST /v1/sandbox/assertions`; that route remains
restricted to the dedicated demo Organization. Use section 4 and
`/docs/reference` for the Writing and Speaking request and response schemas.

Sandbox dispatches are limited per Customer Organization per UTC calendar month
and to 500 across the entire Sandbox Environment per month. The default
per-Organization allowance is 25 in October 2026, the month the allowance
policy was deployed, and 5 in every month after it. The
per-Organization allowance is shared by every key and both skills of that
Organization, and an operator may replace it for a specific month; the global
ceiling includes the demo Organization, so it may be exhausted before a
Customer Organization uses its individual allowance. AIHUB returns
`429 QUOTA_EXCEEDED` at either limit until the next UTC month. During normal
operation, the commercial `rate_limit_rpm` is one allowance per Organization
across all API keys and graded, upload, Sandbox, and job requests. Sandbox
also has its separately owned 5-RPM cap per API key, in addition to that shared
Organization allowance. A Sandbox request can reach its per-key cap while the
Organization allowance still has requests remaining. Both controls are shared
across AIHUB instances, so adding replicas does not multiply either allowance.
Each Organization is limited to one concurrent grading request, and the whole
Environment to ten. If Redis cannot verify a rate-limit decision, AIHUB fails
closed with `503 REDIS_UNAVAILABLE`; the multi-instance implementation is
tracked in [#1571](https://github.com/AiHub-Ecosystem/aihub-be/issues/1571).
The durable monthly allowance remains the hard spending boundary. If the
durable Sandbox quota store is unavailable, the gateway fails closed.

Each downstream dispatch consumes one allowance unit, including a downstream
error or timeout. Replaying a completed Writing request with the same
`Idempotency-Key` returns its stored result without another AI call or allowance
unit, even when the quota has run out. Repeating synchronous Speaking grading
starts another attempt and can consume another unit. For an asynchronous
Speaking job, the optional `Idempotency-Key` can replay the job acceptance.

## 3c. Account Avatar (Customer Web)

An AIHUB User Account can have one Avatar. These routes use the signed-in
user's access token (`Authorization: Bearer ...`), never an API key, and act
only on that account; no route takes an account id.

- `GET /v1/me/avatar` answers `200` with `data.avatar` set to `null` when the
  account has no Avatar. That is a normal state: render the username fallback.
  Otherwise `data.avatar.url` is the image's public origin URL on
  `https://s3.wispace.app`. Load it with a plain `<img>` or unauthenticated
  `GET`; AIHUB does not proxy it. An image that fails to load is a separate
  condition from `avatar: null`.
- To set or replace it, call `POST /v1/me/avatar/uploads` with
  `{ "content_type": "image/png", "byte_size": 1234 }`, then `PUT` the bytes to
  the returned `upload_url` with **all three** returned headers
  (`Content-Type`, `Content-Length`, `Cache-Control`) unchanged, within five
  minutes. Then call `POST /v1/me/avatar/uploads/{asset_id}/complete` within
  one hour of the `PUT`, which answers with the Avatar, including its `url`.
  A completion later than that answers `404` and deletes the object, so upload
  again. JPEG, PNG, and WebP up to
  2 MiB are accepted.
- `DELETE /v1/me/avatar` removes it and always answers `204`.

An account may hold **3** uncompleted, unexpired upload URLs at once and be
issued **10** in any rolling hour. Past either limit, `POST
/v1/me/avatar/uploads` answers `429 RATE_LIMITED` with `retry_after_ms` and no
`upload_url`. An upload URL that expires unconsumed frees its slot on its own,
so abandoning an upload never blocks the next one. Both limits exist so one
account cannot fill object storage; the values are recorded in ADR-0068.

Every upload gets a new URL, so a cached image is never shown under the wrong
Avatar. A removed or replaced image can remain in browser caches for up to an
hour. `409 AVATAR_CHANGED` means another request changed the Avatar first:
read it again before retrying. `503 AVATAR_STORAGE_UNAVAILABLE` is retryable
and includes a short `retry_after_ms` hint. Storage calls stop at the request's
10-second deadline; retry a timed-out completion with the same asset ID.

---

## 3d. Writing Task 1 chart uploads

An API key with `writing.grade` or `writing.exercise` can upload a chart for a
Writing Task 1 grade or exercise.
Use the same End-User ID for upload and grading. If AIHUB assigns the ID
when you create an upload intent, send it in `X-User-Identity` when you
refresh, complete, and grade. The upload is bound to the Organization, End
User, and API-key environment. The no-key Customer Web demo
stays in its fixed Mock mode. The compatible `/v2/ielts/writing/task1/chart-uploads`
routes use the same service and asset records. Use them when the grading or
exercise flow uses `/v2`; an upload created through either major can be completed
through the other.

Create an intent with `POST /v2/ielts/writing/task1/chart-uploads` and
`{ "content_type": "image/png", "byte_size": 1234 }`. JPEG, PNG, and WebP are
accepted up to 10 MiB compressed and 20 megapixels. SVG is rejected. Upload
bytes directly to the signed `POST` URL as `multipart/form-data`, including
every returned `fields` entry and the file under the `file` field, then call
`POST /v2/ielts/writing/task1/chart-uploads/{asset_id}/complete`. An expired
five-minute URL can be refreshed while the one-hour intent is open; refresh
does not extend the intent. Completion downloads the complete staged object,
decodes and verifies the image, applies EXIF orientation, strips source
metadata, and re-encodes it before publishing. The sanitized output is also
limited to 10 MiB; completion returns `413 PAYLOAD_TOO_LARGE` and rejects the
intent if re-encoding exceeds that limit. Malformed or mismatched images are
rejected with `400`. `503 WRITING_CHART_STORAGE_UNAVAILABLE` is retryable, and
an Organization past its hourly limit receives `429 RATE_LIMITED` with
`retry_after_ms` and a `Retry-After` header.

Put the completion response's `image_url` into the Task 1 `image_url` field for
grading or exercise creation. A completed image is publicly readable by anyone
who learns its URL. AIHUB schedules deletion 24 hours after publication; the
15-minute cleanup job deletes it on the first successful run after that
deadline. Do not upload a chart you cannot expose publicly. AIHUB also deletes
private incomplete objects 24 hours after the intent expires. Each Organization is limited to five new intents and five
successful publications per rolling hour. Uploads do not consume grading
quota or create grading or billing records.

The shared chart delivery origin is `https://s3.wispace.app`; URLs include the
environment-specific public bucket path. The upload service remains unavailable
until the matching chart buckets are configured. Public rollout also waits for
the abuse contact and the provider URL-fetch security gate tracked in #376.

To report a chart hosted by AIHUB, email
[lengocanhpyne363@gmail.com](mailto:lengocanhpyne363@gmail.com) with its public
URL and a short description of the concern. AIHUB's target is to triage the
report and respond within one business day.

---

## 4. Endpoints

AI grading and exercise operations are `POST` routes; the three `/v2` Speaking
read-back routes are `GET`. Writing and Speaking JSON-by-URL use
`Content-Type: application/json`; Speaking file grading uses
`multipart/form-data`.

**Optional at start** applies only in Production for Organizations without
active identity verification. See
[how to reuse the generated ID](#starting-a-flow-with-an-aihub-generated-id).

| Path                                                                | `X-User-Identity`                              | `Idempotency-Key` | Max body | AIHUB timeout |
| ------------------------------------------------------------------- | ---------------------------------------------- | ----------------- | -------: | ------------: |
| `/v1/ielts/writing/task1/grade`                                     | Optional at start                              | Required          |   256 KB |           60s |
| `/v1/ielts/writing/task2/grade`                                     | Optional at start                              | Required          |   256 KB |           60s |
| `/v1/ielts/speaking/grading`                                        | Optional at start                              | None              |   26 MiB |           60s |
| `/v1/ielts/speaking/grading-json`                                   | Optional at start for catalogue samples        | None              |   256 KB |           60s |
| `/v2/ielts/writing/task1/grade`                                     | Optional at start                              | Required          |   256 KB |          125s |
| `/v2/ielts/writing/task2/grade`                                     | Optional at start                              | Required          |   256 KB |          125s |
| `/v2/ielts/writing/micro-exercises`                                 | Optional at start                              | Required          |   256 KB |           45s |
| `/v2/ielts/writing/practice-sessions/{session_id}/micro-exercises`  | Required; plain ID or JWT by Organization mode | Required          |   256 KB |           45s |
| `/v2/ielts/writing/practice-exercises/{exercise_id}`                | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |
| `/v2/ielts/writing/practice-exercises/{exercise_id}/attempts`       | Required; plain ID or JWT by Organization mode | Required          |   256 KB |           10s |
| `/v2/ielts/writing/practice-exercises/{exercise_id}/attempts` (GET) | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |
| `/v2/ielts/writing/long-writing-exercises`                          | Optional at start                              | Required          |   256 KB |           35s |
| `/v2/ielts/writing/micro-exercises/grade`                           | Optional at start                              | Required          |   256 KB |           20s |
| `/v2/ielts/writing/practice-exercises/{exercise_id}/grades`         | Optional at start                              | Required          |   256 KB |           20s |
| `/v2/ielts/writing/embed-sessions`                                  | Required; plain ID or JWT by Organization mode | New exercise only |   256 KB |           45s |
| `/v2/ielts/speaking/grading-jobs`                                   | Required; plain ID or JWT by Organization mode | Optional          |   256 KB |           10s |
| `/v2/ielts/speaking/grading-jobs/{job_id}`                          | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |
| `/v2/ielts/speaking/questions/grade`                                | Optional at start                              | None              |   26 MiB |          300s |
| `/v2/ielts/speaking/parts/grade`                                    | Required; plain ID or JWT by Organization mode | None              |   256 KB |          120s |
| `/v2/ielts/speaking/tests/grade`                                    | Required; plain ID or JWT by Organization mode | None              |   256 KB |          120s |
| `/v2/ielts/speaking/responses/{response_id}`                        | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |
| `/v2/ielts/speaking/parts/{part_result_id}`                         | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |
| `/v2/ielts/speaking/tests/{test_id}`                                | Required; plain ID or JWT by Organization mode | None              |     0 KB |           30s |

`POST /v2/ielts/writing/practice-exercises/{exercise_id}/grades` grades one
question (`question_no`, `user_answer`) of an exercise AIHUB retained for this
Organization, Environment and End-User. The path ID must belong to the caller:
a missing or foreign exercise is `404 NOT_FOUND`, and a question number the
exercise does not have, or an answer past the stored exercise's limit, is
`400 INVALID_REQUEST`. Instructions, question content, hints, sample answer,
rubric and note come only from the retained exercise; the body cannot override
them. An `Idempotency-Key` is required: the same key replays the original
grade, and a new key creates a new grade record. The response is the immutable
grade: `grade_id`, `exercise_id`, `question_no`, `score` (1–10 practice score),
`feedback`, `created_at`, `answer_sha256` (SHA-256 of the exact UTF-8 answer)
and `outcome`. Practice attempt responses can be `unverified` (for `short_writing`
and `long_writing`; `short_writing` attempts were refused with `400` before
2.27.0) with
`verified_score: null`, and add `grade_verification` (the selected grade per
question and a reason for each unselected one) and `aggregate_tenths` (the
half-up mean of the selected scores in tenths); `reported_score` is never
used as evidence.

These routes are not grading operations and appear here only so the list is
complete:

| Path                                    | `X-User-Identity` | `Idempotency-Key` | Notes                                                                      |
| --------------------------------------- | ----------------- | ----------------- | -------------------------------------------------------------------------- |
| `/v1/sandbox/assertions`                | Not used          | None              | Dedicated demo Organization only; see section 3a                           |
| `/v1/ielts/speaking/questions`          | Not used          | None              | Public question catalog; no API key needed                                 |
| `/v2/speaking/audio/uploads`            | Optional at start | None              | Requires `speaking.grade`; create, refresh, and complete recording uploads |
| `/v2/ielts/writing/task1/chart-uploads` | Optional at start | None              | Requires `writing.grade` or `writing.exercise`; see section 3d             |

`/v1/sandbox/assertions` takes an API key and a `user_id` in its body; it does
not take `X-User-Identity` because issuing that value is what the route does.
`/v1/ielts/speaking/questions` takes neither credential and is described in
the Speaking grading section. The create, refresh, and complete
`/v2/speaking/audio/uploads` routes require an API key with `speaking.grade`
and bind the recording to the same End-User ID. Refresh and complete require
`X-User-Identity`, including when AIHUB assigned the ID at creation.

### Enumerated values

`chart_type` (Task 1) is case-sensitive and must be one of:
`Bar Chart`, `Line Graph`, `Pie Chart`, `Table`, `Map`, `Process Diagram`,
`Multiple Graphs`.

`language` is optional and currently accepts `vi` only. Feedback is returned
in Vietnamese.

### Text length limits

| Field      | Operations     | Length         |
| ---------- | -------------- | -------------- |
| `question` | Task 1, Task 2 | 1–2,000 units  |
| `topic`    | Task 2         | 1–200 units    |
| `essay`    | Task 1, Task 2 | 1–20,000 units |

`/v2` Writing also refuses an `essay` of more than 1,000 words; see "Moving
Writing from `/v1` to `/v2`".

A unit is a UTF-16 code unit, the unit of JavaScript's `String.length`. A
character outside the Basic Multilingual Plane, such as most emoji, counts as 2. A JSON Schema validator counts code points by default, so it can accept a
text that AIHUB refuses with `400 INVALID_REQUEST`. Check these fields with
`String.length` or the equivalent UTF-16 length in your language, for example
`len(text.encode("utf-16-le")) // 2` in Python.

### Model-generated text in results

The feedback an AI Service writes is model-generated, and it can repeat what the
learner wrote. This covers fields such as `band_reason`, `strengths`,
`explanation`, `improved_version`, `summary_vi`, and the Speaking transcript.
Treat every such field as untrusted plain text: render it as text, never as HTML
or markup, and never use it to build a URL, a query, or a command.

AIHUB removes control characters from these fields before it answers: the C0
and C1 controls other than tab, line feed, and carriage return, and the
bidirectional controls U+202A to U+202E and U+2066 to U+2069. It also bounds
their length. Feedback, explanations, and labels are at most 4,000 units; a
quotation or a transcript is at most 20,000 units. A unit is a UTF-16 code unit,
as in "Text length limits". A response with a longer text, or with a body larger
than its operation's size limit, is refused as `502 AI_SERVICE_CONTRACT_VIOLATION`.

### A worked grading call

Supply the prompt and essay from your own application:

```bash
curl -X POST https://api.example.com/v1/ielts/writing/task1/grade \
  -H "X-API-Key: $AIHUB_API_KEY" \
  -H "X-User-Identity: $USER_IDENTITY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{
        "question": "The chart below shows the total number of minutes (in billions) of telephone calls in the UK, divided into three categories, from 1995-2002. Summarise the information by selecting a reporting the main features, and make comparisons where relevant.",
        "chart_type": "Bar Chart",
        "image_url": "https://s3.wispace.app/ielts-task1/ca95bd4ab522946d",
        "essay": "The bar chart illustrates the total duration, measured in billions of minutes, of telephone calls made in the United Kingdom across three categories between 1995 and 2002. Overall, local fixed line calls were the most popular type throughout the entire period, although their share declined after 1999."
      }'
```

The `image_url` above is a real, reachable URL; the API host is a placeholder
for your own deployment. Use a publicly hosted HTTPS image that can be fetched
without credentials or an expiring signature. AIHUB checks the URL before
dispatch: it rejects non-HTTPS URLs, embedded credentials, non-default ports,
IP literals outside AIHUB's allowed public-address ranges, and host names
reserved for private or local use. AIHUB does not resolve DNS or fetch the
chart.

For Task 1 grading, AIHUB passes the image URL to AI Writing; the current
grading implementation passes it to its configured vision provider for image
retrieval. As of 2026-12-31, a controlled fetcher had been added to Writing's
Task 1 Assistant and Vocabulary routes, but its use on the `/v1`, `/v2`, and
`/v3` grading routes and its Production promotion were not verified. Do not
assume DNS-answer validation, address pinning, redirect refusal, a 10 MiB
response cap, or a 10-second total fetch deadline for this grading request.
Use an image URL that is safe for the configured vision provider to retrieve.

The `image_url` above points at a sample chart AIHUB hosts, showing UK
telephone call minutes from 1995 to 2002, and the question and essay in that
request describe that same chart. Task 1 grading always needs an image you can
reach: it is graded on the chart and the essay together, so a mismatched or
missing image makes the result meaningless. Send a URL for your own chart.

The grading response carries `overall_band`, exactly four `criteria` entries in
a fixed order, `summary`, `suggestions`, `next_steps`, and `annotations` that
quote the essay. Bands are whole or half numbers between 0 and 9. See
`/docs/reference`
for the full schema.

### Speaking grading

Speaking questions come from AIHUB, not from you. Fetch the catalog, pick one,
and send the `question_id` it returns back with the audio. The route is public:
it needs no API key and no assertion.

```bash
curl -sS "$AIHUB_BASE_URL/v1/ielts/speaking/questions?part=1"
```

```json
{ "data": { "part": 1, "questions": [
  { "question_id": "p1_do-you-enjoy-living-in-your-city-or-hometown",
    "part": 1,
    "prompt_text": "Do you enjoy living in your city or hometown?",
    "audio_url": "https://..." }
] }, "meta": { ... } }
```

Each entry also carries a signed `audio_url` for the sample answer, and
`prompt_text` is the exact prompt to show your learner. Send both the
`question_id` and the `prompt_text` from the same entry. Omit `part` to list
all parts at once.

`POST /v1/ielts/speaking/grading` accepts one audio file and the fields below. The
route is synchronous, user-scoped, and does not provide an idempotent replay.
A client retry can therefore start another grading run and another charge; see
[Retrying Speaking safely](#retrying-speaking-safely).

| Field         | Required | Rule                                                                                  |
| ------------- | -------- | ------------------------------------------------------------------------------------- |
| `audio`       | Yes      | One `wav`, `mp3`, `m4a`, `webm`, or `ogg` file; at least 100 bytes and at most 25 MiB |
| `part`        | Yes      | Integer `1`, `2`, or `3`                                                              |
| `question_id` | Yes      | Non-empty id copied from `GET /v1/ielts/speaking/questions`                           |
| `prompt_text` | No       | Prompt used for relevance analysis                                                    |
| `test_type`   | No       | `Practice` or `Full-test`                                                             |
| `test_code`   | No       | Identifier shared by questions in one full test                                       |
| `transcript`  | No       | Existing transcript when the provider supports skipping STT                           |

The multipart request itself is capped at 26 MiB, so a full 25 MiB audio file
fits together with its multipart framing. The 25 MiB file cap mirrors the AI
Speaking service's own limit.

AIHUB checks that the audio bytes match the filename extension on both
multipart grading routes. The caller-supplied `Content-Type` is not proof of
the file format.

Use `X-User-Identity` for any supplied learner identity. AIHUB identifies
the learner by the verified `sub` claim, a Declared User ID, or an ID it
assigns at an eligible Production start. The response uses the common
`{ "data", "meta" }` envelope. See
`/docs/reference` for the complete Speaking response schema.

`POST /v1/ielts/speaking/grading-json` is the URL fallback. It accepts the same
Speaking metadata but replaces `audio` with `audio_url`. The URL must be HTTPS
on the exact host `s3.wispace.app`, and may be at most 2,048 characters. AIHUB
accepts the caller's own uploaded audio only at
`/<configured audio asset bucket>/orgs/<your organization ID>/speaking/aud_<ULID>/original`,
with optional presigned query parameters. It also accepts signed catalog sample
URLs from the configured sample bucket only when their key begins
`speaking-samples/`, and the stable public sample URL shown below. Other buckets,
key shapes, and another Organization's recordings are rejected. A recording URL
must also belong to the same End User who sends the grading request: AIHUB looks
the `aud_<ULID>` up as an accepted Audio asset of that Organization, End-User ID,
and API-key environment, and answers `NOT_FOUND` for an unknown asset, one owned
by another End User, an upload that was rejected or never completed, or a
recording past its 30-day retention. Paths cannot
contain percent-encoding, backslashes, dot segments, or empty segments. AIHUB
also rejects embedded credentials, fragments, other hosts/schemes/ports, and
unknown fields before dispatch. AIHUB validates but does not download the URL;
the provider owns retrieval and does not follow redirects.

### Moving Speaking from `/v1` to `/v2`

`/v2` adds Speaking grading, stored-result retrieval, and asynchronous grading
jobs. It uses the same API key, `speaking.grade` scope, and `X-User-Identity` as
`/v1`; the End-User comes from that identity, not a `user_id` field. Compatible control-plane routes,
the Speaking question catalog, and the audio upload lifecycle also work under
`/v2`. Use `/v2/speaking/audio/uploads` for a v2 grading job. Uploads made
through either major share one asset and publication record with the same
Organization, End-User ID, Environment, and retention checks.

The six synchronous routes are listed below.

| Method | Route                                        | Request                                                                                                                 |
| ------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v2/ielts/speaking/questions/grade`         | Multipart: `audio`, `part` (`1`–`3`), `question_id`; optional `prompt_text`, `test_type`, `test_code`, `part_result_id` |
| `POST` | `/v2/ielts/speaking/parts/grade`             | JSON: `part_result_id`; optional `part`, `test_id`, `test_type`, `expected_question_count`, `response_ids`              |
| `POST` | `/v2/ielts/speaking/tests/grade`             | JSON: `test_id`, and at least one of `part_result_ids` or `response_ids`; optional `test_type` and the other ID list    |
| `GET`  | `/v2/ielts/speaking/responses/{response_id}` | Read a stored question result                                                                                           |
| `GET`  | `/v2/ielts/speaking/parts/{part_result_id}`  | Read a stored Part result                                                                                               |
| `GET`  | `/v2/ielts/speaking/tests/{test_id}`         | Read a stored Test result                                                                                               |

### Async Speaking grading jobs

After completing an Audio upload, submit its `audio_asset_id` with the same
question fields used by v2 question grading. `POST /v2/ielts/speaking/grading-jobs`
answers `202` with `{ "job_id", "status": "queued" }` without calling the AI
Service. You may send an `Idempotency-Key` to replay that acceptance after a
lost response. For 24 hours from the first accepted request, the same key and
body replay the original acceptance; a different body answers `409
IDEMPOTENCY_CONFLICT`. After that window, the key may be reused for a new job,
including with a different body.

A `202` confirms durable acceptance; it does not guarantee success or completion
within 15 minutes. A job expires with `JOB_EXPIRED` while still queued for 15
minutes. A running job has no 15-minute completion deadline. When the AI Service
is full or paused before AIHUB sends the job, the job returns to `queued` and
AIHUB tries again; you do not resubmit it.

The Speaking job backlog counts `queued + running` jobs, initially allowing
**6 per Organization** and **12 across each Environment**, separately in
Production and Sandbox. The Organization bound spans its API keys and End-User
IDs. Completed jobs do not count, even while metering handoff is pending.
Queued jobs past expiry still count until normal worker or sweep recovery settles
them. Lowering a bound preserves accepted jobs and refuses new work while full.

When either bound is full, new submissions return retryable `429 RATE_LIMITED`
with `Retry-After` between **30 and 120 seconds**. AIHUB estimates the remaining
duration of your Organization's oldest running job and rounds up to seconds;
for example, an estimated 79.9 seconds gives `Retry-After: 80`. Estimates below
30 seconds use 30, estimates above 120 use 120, and an Organization with no
running job receives 120, even if other Organizations fill the Environment.
This advice does not reserve a place or guarantee acceptance on retry.

The Organization rate limit, Sandbox API-key rate cap, and Organization retry
budget still apply before a backlog refusal and keep their existing retry hints. If those checks pass, a
backlog refusal precedes monthly quota refusal. Early refusal creates no job or
reservation; a late capacity race loser creates no job or Job quota reservation
and compensates any temporary Sandbox dispatch reservation. Crash or failed
compensation recovery remains tracked in #851. If backlog cannot be verified,
AIHUB returns retryable `503 DATABASE_UNAVAILABLE`, rather than assuming capacity.
Replaying an accepted job requires no new backlog place and retains existing
idempotency and rate/retry admission behavior.

Poll `GET /v2/ielts/speaking/grading-jobs/{job_id}` until `status` is
`succeeded` or `failed`. A successful job includes the usual v2 question result
and its `response_id`; a failed job includes a safe `error` object. Jobs must
be polled by the same Organization, End-User ID, and environment that submitted
them. Both responses use `Cache-Control: no-store`.

```bash
curl -sS -X POST "$AIHUB_BASE_URL/v2/ielts/speaking/grading-jobs" \
  -H "X-API-Key: $AIHUB_API_KEY" \
  -H "X-User-Identity: $AIHUB_USER_IDENTITY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: speaking-answer-001' \
  -d '{"audio_asset_id":"aud_01JQ8Z5R3M7T2VXK4YB6HD8C0E","part":1,"question_id":"p1_hometown"}'
```

Stored-result ownership is scoped to the Organization, the exact End-User ID
from `X-User-Identity`, and the selected environment (`production` or
`sandbox`). A `404 NOT_FOUND` means the identifier is unknown to AIHUB for that
owner; it does not distinguish an unknown identifier from one recorded for
another owner. Results graded before this ownership check shipped have no
AIHUB ownership record, so their `/v2` GETs and aggregation references now
return `NOT_FOUND`; grade them again to create owned results.

If AIHUB cannot record ownership after the provider has graded a request, the
call answers `503 DATABASE_UNAVAILABLE` (retryable) and is not billed. The
graded result is not returned and no ownership is recorded. The `/v2` Speaking
routes keep no replay, so a retry sends the request to the provider again and is
graded and metered as a new call.

For a Part or Test, grade questions first, aggregate the question results into
a Part, then aggregate Part results into a Test. The question response returns
`response_id` and `part_result_id`; the Part request uses `part_result_id` and
can select questions with `response_ids`. A Test request uses `test_id` and
selects its results with `part_result_ids`, `response_ids`, or both. Each list
accepts at most 512 identifiers; a longer one returns `400 INVALID_REQUEST`. Use the
three GET routes to read the stored question, Part, or Test result back.

The v2 `test_type` values are the lowercase `practice` and `full_test`.
For a full Test, send the same `test_code` with every question and the same
value as the Test request's `test_id`. The provider stores the trimmed question
`test_code` as the question result's `data.meta.test_id`; a missing or empty
value is stored as `null`. Test aggregation accepts referenced question results
whose stored `test_id` is `null` or exactly the request's `test_id`
(case-sensitive). The provider rejects a different stored value even when all
questions share that different value.

Part aggregation applies a different check: the provider rejects a Part whose
questions contain two or more distinct non-null stored `test_id` values. The
Part request's `test_id` labels the Part result and is not compared with the
stored values; if omitted, the stored value is used.

The response uses the common `{ "data", "meta" }` envelope. Every `data.meta` has `schema_version` (`2.4`), `result_type`, `test_id`,
`test_type`, and `graded_at`. A question result also has `part`, `question_id`,
`response_id`, and `part_result_id`; a Part result has `part_result_id`, `part`,
`question_count`, and `total_speaking_seconds`; a Test result has
`question_count`, `total_speaking_seconds`, and `parts_completed`.
`data.scores` contains `overall` (0–9 in half-band steps), integer scores from
0–9 for `fluency_coherence`, `lexical_resource`, `grammatical_range_accuracy`,
and `pronunciation`, plus the boolean `is_provisional`.
`data.overall_feedback` contains `overview_vi` and `details`, whose entries have
`criterion` and `comment_vi`. Every result also has `data.criteria` with
`fluency_coherence`, `lexical_resource`, `grammatical_range_accuracy`, and
`pronunciation`. Each criterion has `summary.reason_for_band_vi`,
`summary.strengths_vi`, and `summary.areas_for_improvement_vi`; its
`diagnostics` is `null` on Part and Test results and a list of located findings
on question results. Each finding has `reference` (`token_range`, `text`,
`start_ms`, and `end_ms`), `kind`, `error_codes`, `explain_vi`, `improvement`,
and `improvement_vi`; reference timings can be `null`. A question result also
has `data.transcript` with `text`, `stats.word_count`,
`stats.speaking_seconds`, and `tokens` containing `index`, `text`, `start_ms`,
and `end_ms` (either timing can be `null`). Where the AI service has no value, the field is `null`: `data.meta.test_id` when the request named no test; on a question result `data.meta.part_result_id` when it named no Part, and `data.transcript.stats.word_count` and `speaking_seconds` for a recording without speech. On a Part or Test result, `data.meta.total_speaking_seconds` is `null` when the graded recordings held no speech. In `data.criteria.*.diagnostics`, a finding's `error_codes`, `explain_vi`, `improvement` and `improvement_vi` can be `null`.

Every Speaking v2 result also has `data.error_priority`, an ordered list of up
to three provider-ranked entries. Each entry contains `rank`, `group`, `code`,
`name_en`, `name_vi`, and `reason_vi`. An empty list from the provider means it
reported no priority errors. A legacy asynchronous result persisted before the
field existed is also returned with an empty list for compatibility; in that
case, priority data is unavailable. Treat `group` and `code` as open-ended
strings so new provider values remain usable.

The provider's current codebook is `speaking_v3.1`; some PR, LR, and GRA code
meanings or numbers changed from the earlier codebook, while stored results
keep their original codes. AIHUB does not expose the provider codebook version
in its public response, so treat error codes as opaque when reading historical
results. Do not infer one stable meaning from a code alone.

Compared with `/v1`, v2 does not return `scorability`, `relevance`,
`pause_count`, `duration_seconds`, `grammar_errors`, `vocabulary_upgrades`,
`strong_point_vi`, `action_plan_vi`, or the `/v1` `pronunciation_detail`
structure. `ielts/speaking/grading-json` has no v2 counterpart and stays on
`/v1`. Writing has its own `/v2` routes, described below. `/v1` stays available alongside `/v2`; its `Deprecation` and `Sunset` headers carry its retirement dates.

Only the three POST routes are billed. A GET never adds a charge. The POSTs do not accept an
`Idempotency-Key`; retrying the question grading POST after a network failure
can grade and charge twice. For a Part or Test, look the result up by your own
ID before reposting; see [Retrying Speaking safely](#retrying-speaking-safely).

The provider writes a question result before answering and says it is normally
readable or usable in aggregation immediately; v2.4 has no one-to-two-second
read delay. Part and Test aggregation wait briefly for answers still being
saved before returning `404`. In the rare case that the provider returns a
grade despite a failed result write, later reads return `NOT_FOUND`; re-grade
the question because retrying the read will not help. An unknown or foreign
result ID also returns `NOT_FOUND`. Aggregation failures use the existing
`AI_SERVICE_ERROR` family. `429 AI_SERVICE_THROTTLED` responses carry
`Retry-After` on `/v1` and `/v2`.

### Retaining a Speaking recording

The grading route above forwards bytes to the AI Speaking service and keeps
nothing. To store a recording as a durable AIHUB asset, upload it directly to
object storage instead. Audio bytes never pass through AIHUB. The create,
refresh, and complete routes all require an API key with `speaking.grade`.

1. `POST /v2/speaking/audio/uploads` with
   `{ "content_type": "audio/wav", "byte_size": 204800 }`. It answers `201`
   with an `asset_id`, an `upload_url`, `method: "PUT"`, the two headers you
   must send unchanged (`Content-Type`, `Content-Length`), `expires_at` for
   that URL, and `intent_expires_at` for the upload itself. If AIHUB assigns
   the End-User ID, save the response header `X-User-Identity` and send it
   on refresh, completion, and grading requests for that recording.
2. `PUT` the bytes to `upload_url` with exactly those headers, within five
   minutes.
3. `POST /v2/speaking/audio/uploads/{asset_id}/complete` within one hour of
   step 1. It verifies the stored object's type and size, then answers `201`
   with the asset and `retention_expires_at` 30 days later. Repeating a
   successful completion answers `200` with the same asset.

```bash
curl -sS -X POST "$AIHUB_BASE_URL/v2/speaking/audio/uploads" \
  -H "X-API-Key: $AIHUB_API_KEY" \
  -H "X-User-Identity: $ASSERTION" \
  -H 'Content-Type: application/json' \
  -d '{"content_type":"audio/wav","byte_size":204800}'
```

```json
{
  "data": {
    "asset_id": "aud_01JQ8Z5R3M7T2VXK4YB6HD8C0E",
    "upload_url": "https://s3.wispace.app/orgs/org_.../upload?X-Amz-...",
    "method": "PUT",
    "headers": { "Content-Type": "audio/wav", "Content-Length": "204800" },
    "expires_at": "2026-10-03T12:05:00Z",
    "intent_expires_at": "2026-10-03T13:00:00Z"
  },
  "meta": { "request_id": "req_..." }
}
```

The URL is short-lived while the upload stays open for an hour. If it expires
first, `POST /v2/speaking/audio/uploads/{asset_id}/refresh` issues a new
five-minute URL for the same asset, key, content type, and byte size; it does
not extend the one-hour window. AIHUB chooses the object key, so no filename
and no Organization or End-User ID is ever taken from your request body.

Accepted `content_type` values are exactly `audio/wav`, `audio/mpeg`,
`audio/mp4`, `audio/webm`, and `audio/ogg`; aliases such as `audio/x-wav` are
refused. `byte_size` must be from 100 bytes through 25 MiB. Completion reads
the object's storage-reported metadata, so a `PUT` whose real bytes differ
from what you declared is refused and its object deleted.

`404` means the intent is gone, expired, or belongs to another Organization or
End-User ID. A completion sent before storage has the object yet is retryable
until the intent expires. `503 SPEAKING_AUDIO_STORAGE_UNAVAILABLE` is retryable
and leaves the intent open.

Each Organization is limited to **8** open upload intents, **60** new intents
per rolling hour, and **5 GiB** of stored Audio at once (completed assets plus
what open intents may still store). These cap the Organization across all of
its API keys, not one key. Past either intent limit,
`POST /v2/speaking/audio/uploads` answers `429 RATE_LIMITED` with
`retry_after_ms`; past the storage limit it answers `429 QUOTA_EXCEEDED`. Either
refusal returns no `upload_url` and creates no intent. An intent that expires
unused frees its slot, so abandoning an upload never blocks the next one.
Recordings are accepted for 30 days, and until scheduled deletion of expired
recordings ships ([#209](https://github.com/AiHub-Ecosystem/aihub-be/issues/209))
their bytes keep counting toward the 5 GiB ceiling. The values are recorded in
ADR-0070.

This public sample is a candidate's answer to the matching Part 1 question,
not audio of the examiner reading the prompt. Its URL has no signature or
credentials and can be fetched without authentication.

```bash
curl -sS -X POST "$AIHUB_BASE_URL/v1/ielts/speaking/grading-json" \
  -H "X-API-Key: $AIHUB_API_KEY" \
  -H "X-User-Identity: $AIHUB_USER_IDENTITY" \
  -H 'Content-Type: application/json' \
  -d '{
    "audio_url": "https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm",
    "part": 1,
    "question_id": "p1_do-you-enjoy-living-in-your-city-or-hometown",
    "prompt_text": "Do you enjoy living in your city or hometown?",
    "test_type": "Practice"
  }'
```

### Moving Writing from `/v1` to `/v2`

`/v2` grades Writing on the AI Writing service's v3 pipeline. It uses the same
API key, `writing.grade` scope, `X-User-Identity` and required `Idempotency-Key`
as `/v1`, and takes the same request body (`question`, `chart_type` for Task 1
or `topic` for Task 2, `essay`, and for Task 1 `image_url`, with the limits in
"Text length limits"). Task 1 gets its `image_url` from the `/v2` chart
upload routes in section 3d. The `/v1` upload paths remain available during migration and refer to the same asset records. Two things differ:

| Method | Route                           |
| ------ | ------------------------------- |
| `POST` | `/v2/ielts/writing/task1/grade` |
| `POST` | `/v2/ielts/writing/task2/grade` |

- **An essay is at most 1,000 words.** A word is a run of non-whitespace
  characters. AIHUB refuses a longer essay with `400 INVALID_REQUEST` before it
  calls the AI service, and it is never billed.
- **The AIHUB budget is 125 seconds**, not 60. v3 typically takes 30 to 45
  seconds and can take up to 120. **Set your client timeout to at least 160
  seconds** for these routes. If the AI service gives up at 120 seconds you get
  `504 AI_SERVICE_TIMEOUT`. A request that carried an `Idempotency-Key` and timed
  out on our side is still allowed to finish and be stored, as in section 7.

The response uses the common `{ "data", "meta" }` envelope. `data` has:

- `overall_band`: 0–9 in half-band steps.
- `criteria`: an array of four entries, always in this order: `task_achievement`
  (Task 1) or `task_response` (Task 2), `coherence_cohesion`, `lexical_resource`,
  `grammatical_range_accuracy`. Each entry has `id`, `band`, `band_reason`,
  `strengths`, `areas_for_improvement`, `errors`, `suggestions` and
  `feedback_detail`. An error has `quote`, `error_codes` (a code such as
  `LR03`), `error_name`, `explanation` and `improved_version`; a suggestion has
  `quote`, `explanation` and `improved_version`. These are upgrades, not errors.
- `overall_assessment`: `summary` (`overall`, `detail`, `cta`) and `progress`
  (`status`, and the lists `error_recur`, `error_impro` and `error_new`), which
  reports on this essay against the End-User's earlier results.
- `error_priority`: up to three provider-ranked Writing priority errors. Each
  entry has `rank`, `group`, `code`, `name_en`, `name_vi` and `reason_vi`; the
  provider's order is preserved. `code` is open-ended, and `group` is one of
  `task_achievement_response_coherence_cohesion`, `lexical_resource` or
  `grammatical_range_accuracy`.
- `data_micro`: the errors grouped by criterion and then by code, as
  `{ "<criterion>": { "<code>": { "prompt", "question_type", "comments": [{ "quote", "explanation" }] } } }`.
  It is empty (`{}`) when no error was found. Exercise routes take one selected
  error in the AIHUB-owned request shape below; they do not accept `data_micro`
  unchanged.

Feedback text is Vietnamese or English as the AI service writes it, and AIHUB
passes it through unchanged, including a leading `- ` that some strings carry.
The AI service's token counts, cost, processing time and reasoning notes are not
part of the response. The error codes in `data_micro` and in `errors` are
informational: **tolerate a code that is not in this list**, because the AI
service can add or rename codes without a new API major. The criterion keys of
`data_micro` are also open; a client that renders the grammar group should
accept both `grammar_range_accuracy` and `grammatical_range_accuracy`.

| Code    | Meaning                                          |
| ------- | ------------------------------------------------ |
| `TA01`  | Missing or Inadequate Overview                   |
| `TA02`  | Faulty Key Feature Selection                     |
| `TA03`  | Inaccurate Reporting of Visual Information       |
| `TA04`  | Inappropriate Content                            |
| `TA05`  | Copied Wording from the Prompt                   |
| `TA06`  | Underlength (Task 1)                             |
| `TR01`  | Inadequate Response to Task Requirements         |
| `TR02`  | Off-Topic or Topic Shift                         |
| `TR03`  | Unclear or Missing Position                      |
| `TR04`  | Inconsistent Position                            |
| `TR05`  | Weak Development and Support                     |
| `TR06`  | Logical Fallacy                                  |
| `TR07`  | Memorised or Template Content                    |
| `TR08`  | Underlength (Task 2)                             |
| `CC01`  | Faulty Paragraphing                              |
| `CC02`  | Missing or Weak Topic Sentence                   |
| `CC03`  | Multiple Central Topics in One Paragraph         |
| `CC04`  | Illogical Sequencing of Ideas                    |
| `CC05`  | Missing or Inaccurate Connector                  |
| `CC06`  | Overuse or Mechanical Use of Connectors          |
| `CC07`  | Faulty Reference, Substitution and Ellipsis      |
| `CC08`  | Weak Information Flow (Theme–Rheme Breakdown)    |
| `LR01`  | Spelling                                         |
| `LR02`  | Word Formation (Affixation and Compounding)      |
| `LR03`  | Word Choice (Semantic and Contextual Inaccuracy) |
| `LR04`  | Collocation                                      |
| `LR05`  | Inappropriate Academic Style                     |
| `LR06`  | Repetition and Limited Lexical Range             |
| `LR07`  | Redundancy and Wordiness                         |
| `GRA01` | Tense                                            |
| `GRA02` | Subject–Verb Agreement                           |
| `GRA03` | Verb Form (Non-Finite and Modal Complementation) |
| `GRA04` | Voice (Active–Passive)                           |
| `GRA05` | Word Class (Part of Speech)                      |
| `GRA06` | Article                                          |
| `GRA07` | Singular, Plural and Countability                |
| `GRA08` | Pronoun Form and Agreement                       |
| `GRA09` | Preposition                                      |
| `GRA10` | Word Order                                       |
| `GRA11` | Sentence Boundary Error                          |
| `GRA12` | Clause Structure and Conjunction Misuse          |
| `GRA13` | Relative Clause                                  |
| `GRA14` | Conditional and Subjunctive                      |
| `GRA15` | Comparative Structure                            |
| `GRA16` | Parallel Structure                               |
| `GRA17` | Modifier Placement (Dangling / Misplaced)        |
| `GRA18` | Punctuation and Capitalisation                   |
| `GRA19` | Sentence Variety and Structural Range            |

The table above lists currently known codes; it is not a closed set. Error
codes are provider-owned and informational. Pass a selected code through as
received, and tolerate new or renamed values without branching on them.

### Creating and grading Writing exercises

Use an API key with `writing.exercise`, the same `X-User-Identity` mode as
grading, and a unique `Idempotency-Key` for each new request. Reusing the same
key and body replays the completed response for 24 hours.

| Method | Route                                                              | AIHUB timeout |
| ------ | ------------------------------------------------------------------ | ------------: |
| `POST` | `/v2/ielts/writing/micro-exercises`                                |           45s |
| `POST` | `/v2/ielts/writing/practice-sessions/{session_id}/micro-exercises` |           45s |
| `POST` | `/v2/ielts/writing/long-writing-exercises`                         |           35s |
| `POST` | `/v2/ielts/writing/micro-exercises/grade`                          |           20s |

A micro request selects one error. Its public body has `topic` (up to 200
characters), `writing_task` (`1` or `2`), `criterion`, `error_code`, `prompt`
(up to 2,000 characters), `question_type`, one or more `comments` with `quote`
and `explanation` up to 1,000 characters each, and optional `image_url` (up to
2,048 characters). `exercise_type` may be omitted or null to let the provider
choose, or set to one of `multiple_choice_single`,
`multiple_choice_multiple`, `choose_from_list`, `gap_filling`, `annotation`,
`reorder`, or `short_writing`.

Use the standalone micro-exercise route when your application owns session
grouping and exercise history. Each call creates one independent exercise and
has no practice-session path parameter. It accepts but ignores the v3-only
`exercise_index` and `reference` fields; the v2 top-level `prompt`,
`question_type`, and `comments` remain required, and other extra fields are
rejected. Use the practice-session route below for a persisted exercise plan.

For practice-session exercises, create and retain one UUID per session as
`session_id`. Send `exercise_index` (a positive integer), `topic`,
`writing_task`, `criterion`, and `error_code`. Keep `writing_task` and
`error_code` fixed within a session. You may include one `reference` containing
`prompt`, `question_type`, `comments`, and optional `image_url` under the same
limits. Writing selects the exercise type.

`data.planned_types` lists the planned types in index order. A new session can
start with any of indices 1–3. To extend an existing plan, request the next
index after the end of the plan. Skipping past that index or changing the task
or error code returns `409 WRITING_SESSION_CONFLICT`.

If Writing is already generating the requested index, AIHUB returns
`409 WRITING_GENERATION_IN_PROGRESS` with `retryable: true`. Honor
`Retry-After` when present, then retry the same session, idempotency key and
body.

Use a new `Idempotency-Key` for each new request. Retry with the same session
UUID, key, and body, and honor `Retry-After`. A replay returns the plan snapshot
from the original response and consumes no additional quota. A new successful
Production dispatch counts once even if Writing returns an already-generated
exercise. The existing exercise grading route also accepts short-writing
exercises from a practice session.

Practice-session creation has passed its Production rollout gates
([ADR-0202](adr/0202-writing-practice-sessions.md)). Concurrent creation
requests for the same session and exercise index share one generation,
including when the first caller disconnects during generation. If generation
times out, AIHUB returns `504 AI_SERVICE_TIMEOUT` at its origin. Retry using
the original session, idempotency key, and body after backoff.

A successful practice-session creation also returns `data.meta.exercise_id`,
the AIHUB identifier of the retained exercise snapshot. Creating the same
session and `exercise_index` again — with a new key, or after the 24-hour
replay window expires — returns the same `exercise_id` and the same exercise
content. Read the retained snapshot any time with
`GET /v2/ielts/writing/practice-exercises/{exercise_id}` (same Organization,
Environment, and End-User ID; any other owner receives `404`); the read
returns the `planned_types` recorded when the exercise was stored and spends
no quota. A completed replay recorded before `exercise_id` existed carries
none and cannot be read this way; repeat the create with a new key to obtain
one. `data.meta.id` remains the provider identifier and grants no access.

Standalone Long Writing creation uses
`POST /v2/ielts/writing/long-writing-exercises`; it has no `session_id` or
`exercise_index`. New responses include `data.meta.exercise_id`, which can be
read through the same owner-scoped exercise GET, graded through the retained
grade route, and submitted to the attempt and history routes. The GET returns
the stored Long Writing response without `planned_types`. Existing completed
replays from before retained IDs were added remain unchanged and cannot be
reopened; repeat creation with a new key to receive a retained ID. After AIHUB
completes creation, repeating the same owner, key, and body replays the same
exercise. If a failure is ambiguous before AIHUB records completion, a retry
may generate a different exercise until provider replay is enabled and
verified.

Submit one immutable attempt per learner completion with
`POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` and a
required `Idempotency-Key`. The body carries `answers` keyed by
`questions_no` as a decimal string, and optional `reported_score`,
`duration_ms`, and `completed_at`. The value shape follows the exercise
type: a string for `gap_filling`, `choose_from_list` and
`multiple_choice_single` (for example `{ "1": "increases" }`); an array of
option letters for `multiple_choice_multiple` and `reorder` (for example
`{ "1": ["B", "D"] }`); and an array of `{ start, end }` UTF-16 spans into
`text_for_annotation` for `annotation`. Only these new objective types can
carry array answers; `gap_filling` answer values and scoring are unchanged
from 2.26.0. A question key that is not a canonical decimal string (for
example `"01"`) is now `400 INVALID_REQUEST` for every type; 2.26.0 silently
dropped it. The server verifies the score from the retained exercise snapshot
and answer key and returns `verified_score` beside the separately stored
`reported_score` and the server `server_receipt_time`. Unanswered questions
stay in the denominator. An answer for a question that is not in the
exercise, a value of the wrong type, a letter or option text that is not
offered, or an annotation span that is out of range, splits a surrogate
pair or overlaps another is `400 INVALID_REQUEST` with a field path.
Long Writing answers are strings up to 4,000 characters; short-writing
answers are limited to 1,500. A Long Writing attempt is verified only after
every question has a successful grade for the exact submitted answer. Its
verified score is the mean of those question scores rounded half-up to one
decimal.
Repeating the same key and body replays the original attempt; reusing the
key with a changed body is `409 IDEMPOTENCY_CONFLICT`, and an intentional
resubmission uses a new key. Submission spends no provider quota. Attempts
against `short_writing` and `long_writing` exercises are accepted and verified
against successful grades stored before the attempt.

Read the history with
`GET /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` (same
Organization, Environment and End-User ID; any other owner receives `404`).
The page is newest-first by the server receipt time, ties broken by attempt
ID, and carries `attempts` plus `next_cursor` (`null` on the last page). Pass
`limit` (1-200, default 20) and the previous `next_cursor` as `cursor`: the
cursor is bound to its owner and exercise, so replaying it elsewhere or
against another exercise is `400 INVALID_REQUEST`. `completed_at` is the
informational client timestamp; ordering and verification use the server
times. Each attempt keeps its `reported_score`, its `verified_score`,
`grade_verification` and status as they were at submission, so grading after
the attempt never rewrites it. Reading spends no provider quota.

Practice-session creation also refuses an objective answer key AIHUB cannot
grade: annotation phrases must occur exactly once as whole words (#2410) and
may not be missing, overlapping, padded or repeated; reorder and
multiple-choice keys must be valid; choose-from-list needs at least two
options; question numbers must be unique; and a `gap_filling` key needs
non-blank alternatives (2.26.0 accepted none or a blank one). An attempt
against a stored key with a blank alternative now fails with a server error
instead of grading an empty answer as correct.

To embed Writing practice exercises in your page, see
[Embedded Writing practice](#embedded-writing-practice).

In Sandbox, a practice session keeps the Writing upstream selected for its
first dispatch. If Writing Dev dispatch is paused, a request that needs that
upstream returns `409 WRITING_SESSION_RESTART_REQUIRED` with
`error.retryable: false`. To continue during the pause, start a new session
with a new UUID and `Idempotency-Key`. A completed replay remains available
under its original key and normal replay rules.

Long-writing creation uses the same error fields inside `errors`, with two to
four entries. Task 1 image URLs must be public HTTPS URLs; the chart upload flow
in section 3d also accepts `writing.exercise` keys. The grade request includes
`exercise_type` (`short_writing` or `long_writing`), `instruction`,
`question_no`, `question_text`, `question_image`, `hint`, `sample_answer`,
`ai_grading_rubric`, optional `note`, and `user_answer`. Answers are limited to
1,500 characters for short writing and 4,000 for long writing.

All four routes allow a 256 KB request body and return the common `{ "data",
"meta" }` envelope. Creation responses identify their variant with
`data.meta.type`; each exercise row contains its question and answer key. Keep
answer keys from learners until appropriate. Grading returns `data.score` and
`data.comment` (a non-empty string); the score is a 1–10 practice score, not
an IELTS band. A provider response with a score outside 1–10 or an empty
comment is a soft fail that returns `502 AI_SERVICE_CONTRACT_VIOLATION` and
spends no quota. AIHUB does not return provider cost, usage, or
processing-time fields. A provider may refuse an unsupported error-code and
exercise-type combination with `400 INVALID_REQUEST`.

Compared with `/v1`, `/v2` does not return `language`, `summary` as one string,
`suggestions` and `next_steps` as lists of strings, or `annotations`; `errors` and
`suggestions` now sit inside each criterion and `progress` is new. `/v1` Writing
stays available alongside `/v2`; its `Deprecation` and `Sunset` headers carry
its retirement dates.

---

## Embedded Writing practice

You can embed AIHUB's hosted Writing practice UI in a single `<iframe>` so
learners answer, grade, and submit exercises without a message relay on your
page. That flow is called **session mode**. If you serve the iframe under your
own domain or want every browser call to pass through your backend, use the
[advanced `postMessage` relay mode](#advanced-postmessage-relay-mode).

Session mode is available in Sandbox and in Production.

### Writing embed quick start

Four steps take one learner from your backend to a finished attempt:

#### 1. Register your page's origin

An Organization owner or admin can register the page origin in the Console,
separately for Production and Sandbox. Contact AIHUB support if Console access
is unavailable. No operator approval or proof of domain ownership is required.

- Each Organization and Environment can register up to **20** origins.
- An origin must be exact lowercase `https://host[:port]` with a lowercase ASCII
  DNS host or plain IPv4 address. DNS labels are 1–63 letters, digits, or
  hyphens, start and end with a letter or digit, and total at most 253
  characters. IPv6, a trailing dot, empty labels, wildcards, policy separators,
  paths, queries, and fragments are refused.
- In Sandbox only, `http://localhost:<port>` is accepted for local development.
- AIHUB returns your public `embed_id` (it also appears as `e=` in every
  `iframe_url`).
- Removing an origin stops open iframe sessions on that origin from working.

#### 2. Create a session from your backend

Call `POST /v2/ielts/writing/embed-sessions` from your server with an API key
that has `writing.exercise` and the learner's identity (`X-User-Identity`, or a
Signed User Assertion if your Organization requires one). Never call this route
from the browser.

Send **either** new-exercise inputs **or** a retained `exercise_id`. Never mix
both forms and never send extra fields. Omit `parent_origin` only when your
Organization has exactly one registered origin for that Environment.

**Option A: Create a new exercise and open it**

Include a fresh `Idempotency-Key` header. It is required for this form.
Optional `reference` accepts `prompt`, `question_type`, `comments`, and (for
Task 1 only) `image_url` on `https://s3.wispace.app`. Objective,
`short_writing`, and `long_writing` exercises are all supported.

```bash
curl -sS --max-time 60 -X POST 'https://api.aihubproduction.com/v2/ielts/writing/embed-sessions' \
  -H "X-API-Key: $SANDBOX_API_KEY" \
  -H 'X-User-Identity: student_456' \
  -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{
    "topic": "Climate change",
    "writing_task": 2,
    "criterion": "task_response",
    "error_code": "TR01",
    "parent_origin": "https://app.example.com"
  }'
```

Repeating the same `Idempotency-Key` and body replays the same `exercise_id`
with a **new** `iframe_url` and token without spending extra quota, even after
the previous token has expired.

**Option B: Reopen an existing exercise**

Pass the learner's retained `exercise_id` (returned by an earlier session call,
a practice-session create, or a Long Writing create). `Idempotency-Key` is not
needed for this form; AIHUB ignores it and issues a new token on every call
without spending quota.

```bash
curl -sS --max-time 60 -X POST 'https://api.aihubproduction.com/v2/ielts/writing/embed-sessions' \
  -H "X-API-Key: $SANDBOX_API_KEY" \
  -H 'X-User-Identity: student_456' \
  -H 'Content-Type: application/json' \
  -d '{
    "exercise_id": "11111111-1111-4111-8111-111111111111",
    "parent_origin": "https://app.example.com"
  }'
```

**Response (`201 Created`, `Cache-Control: no-store`)**

Both forms return the same envelope:

```json
{
  "data": {
    "iframe_url": "https://sandbox.aihubproduction.com/embed/writing-micro/v1/?e=emb_01J00000000000000000000001&parent=https%3A%2F%2Fapp.example.com&mode=session#token=<43-char-token>",
    "exercise_id": "11111111-1111-4111-8111-111111111111",
    "expires_at": "2026-12-27T07:00:00.000Z"
  },
  "meta": {
    "request_id": "req_01J00000000000000000000001"
  }
}
```

Use `data.iframe_url` verbatim. Do not parse or rebuild it. Store
`data.exercise_id` with the learner so you can reopen the exercise and read its
history later.

#### 3. Render one iframe tag

```html
<iframe
  src="<iframe_url>"
  title="Writing practice"
  referrerpolicy="no-referrer"
  style="width: 100%; height: 900px; border: 0"
></iframe>
```

- `src` (required): the exact `iframe_url` returned by AIHUB. The query string
  (`e`, `parent`, `mode=session`) selects the frame policy. The `#token=...`
  fragment holds the bearer token and stays in place so reloading the frame
  reopens the exercise.
- `title` (recommended): accessible label for screen readers.
- `style` (recommended): give the frame a size, because browsers default to
  300 by 150 pixels. The content scrolls inside a fixed height. To fit the
  content instead, listen for the iframe's [`resize` message](#messages).
- `referrerpolicy="no-referrer"` (optional): keeps your page path and query out
  of the `Referer` header.
- No `allow` permissions are needed (the iframe does not use camera,
  microphone, clipboard, fullscreen, or popups).
- No `sandbox` attribute is required. If you add `sandbox`, include at least
  `allow-scripts allow-same-origin` so the script can run and call its own
  AIHUB origin. AIHUB omits `X-Frame-Options` and enforces
  `Content-Security-Policy: frame-ancestors <parent>`.

**Treat `iframe_url` as a secret.** It expires four hours after creation.
Create a fresh session per learner and per visit. Never log `iframe_url`, write
it to a database, send it to analytics, or cache it.

The iframe warns the learner once about five minutes before expiry (or
immediately if less time remains). At expiry, or after a `401`, it stops
grading and submitting while keeping typed answers visible, and asks the learner
to reopen the exercise from your page. Unsent typed answers are lost on reload.
Replacing only the `#token=...` fragment on an already-loaded iframe reloads it
with the new session.

#### 4. Read results from your backend

Read authoritative attempt records with your API key (`writing.exercise`) and
the same learner identity:

```bash
curl -sS --max-time 30 \
  'https://api.aihubproduction.com/v2/ielts/writing/practice-exercises/11111111-1111-4111-8111-111111111111/attempts?limit=20' \
  -H "X-API-Key: $SANDBOX_API_KEY" \
  -H 'X-User-Identity: student_456'
```

The response lists `attempts` newest first and returns `next_cursor` (`null` on
the last page; `limit` is 1–200, default 20). To fetch the stored exercise
snapshot, call `GET /v2/ielts/writing/practice-exercises/{exercise_id}`.

In session mode, the iframe posts `attempt.completed` with
`{ "exercise_id": "...", "attempt_id": "..." }` after storing an attempt. Treat
that message only as a hint to refresh your backend view. Never trust a browser
message as proof of a score or completed attempt.

### Session expiry, quota, limits, and Sandbox

| Topic     | Details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Expiry    | Fixed **4 hours** from creation, with no extension. Reloading works until then. A session also stops early when its creating API key is revoked, rotated, expired, loses `writing.exercise`, or changes Environment/Organization; when the Organization is suspended; when `parent_origin` is removed; when the learner is erased; or when the exercise is missing. There is no early-logout route: remove the iframe.                                                                                 |
| Quota     | New-exercise creation and in-iframe writing grading spend the creating Organization's monthly quota, billing, and `rate_limit_rpm`. Reopening by `exercise_id`, loading the exercise, submitting attempts, and loading question images spend **no quota**. Replayed creates and replayed grades spend no extra quota. Unbilled failures spend no quota.                                                                                                                                                |
| Limits    | Max **20** registered origins per Organization and Environment. Session calls: **30 req/min per session** across exercise load, attempt submit, and grade; **120 req/min per session** dedicated to question images (both Environments, separate from the 30 req/min limit, Organization `rate_limit_rpm`, and Sandbox 120 req/min key bucket). Per exercise across all sessions: **5 provider grades per question per rolling 24 hours** and **20 attempts per rolling 24 hours** (replays excluded). |
| Content   | Iframe load returns up to the **20** newest attempt summaries (history route supports up to 200 per page). Answer limits: **1,500** chars (`short_writing`), **4,000** chars (`long_writing`), **2,000** chars (objective). Request bodies: max **256 KiB**. Question images: JPEG, PNG, or WebP, max **10 MiB**. `reference.image_url` (Task 1 only): max **2,048** chars, HTTPS port 443 on `https://s3.wispace.app` only.                                                                           |
| Timeouts  | Backend `POST /v2/ielts/writing/embed-sessions`: **45 s** (use at least 60 s client timeout). Iframe client timeouts: **15 s** for exercise load, attempt submit (backend **10 s**), and question images; **25 s** for writing grading (backend **20 s**).                                                                                                                                                                                                                                             |
| Sandbox   | Backend calls work on `https://api.aihubproduction.com` with your Sandbox key. Because iframe calls carry no API key, Sandbox `iframe_url` values use `https://sandbox.aihubproduction.com` (Production uses `https://api.aihubproduction.com`). In Sandbox, session creation and grading keep the **5 req/min per API key** cap; exercise loads and attempt submits share a separate **120 req/min per creating API key** bucket across its sessions.                                                 |
| Same-host | Session mode only runs on AIHUB's host. If you reverse-proxy the iframe under your own domain, use [relay mode](#advanced-postmessage-relay-mode).                                                                                                                                                                                                                                                                                                                                                     |

A control-plane change that stops a session takes effect on the next iframe
request after the change completes. A request already admitted may finish.

In Sandbox, creating a new exercise and grading from the iframe each use one
dispatch of your
[shared Sandbox allowance](#shared-sandbox-allowance) instead of the monthly
quota. The default allowance is small, so ask AIHUB to raise it before you test
with a class. When it runs out, these calls return `429 QUOTA_EXCEEDED`; opening
stored exercises and submitting attempts still work.

The iframe never receives answer keys or grading rubrics. In session mode,
AIHUB returns only display fields: `meta` (`type`, `exercise_id`, and optional
`id`, `topic`, `instruction`, `difficulty`, `number_of_questions`) and each
question's `questions_no`, `question_text`, `has_image`, and optional `options`,
`text_for_annotation`, and `hint`. It never sends `correct`, `explanation`,
`question_image`, `sample_answer`, `ai_grading_rubric`, `note`, `ai_grading`,
`error_code`, or `rationale_for_exercise`. Attempt results contain totals only:
`{ correct_count, total }` for objective exercises, `{ aggregate }` (1–10, one
decimal) for verified writing attempts, or `null` for unverified writing
attempts.

The table below summarizes errors returned by session creation, iframe entry
loads, and iframe session calls. See [Errors](#8-errors) for the common error
envelope and retry rules.

| HTTP | Error code(s)                                                                                                                                                                             | When it happens                                                                                                                                                                                                                                                           | What to do                                                                                                  |
| ---: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
|  400 | `INVALID_REQUEST`                                                                                                                                                                         | Invalid body, both or neither request form, unknown field, unregistered or missing `parent_origin`, missing/invalid `Idempotency-Key` (new exercise, submit, or grade), `reference.image_url` outside `https://s3.wispace.app`, invalid task/criterion, or rejected input | Fix the request before retrying                                                                             |
|  401 | `UNAUTHORIZED`, `USER_IDENTITY_REQUIRED`, `INVALID_USER_IDENTITY`                                                                                                                         | On session creation: missing/invalid API key or learner identity. On any iframe session call: one `401 UNAUTHORIZED` covers missing, malformed, unknown, expired, or stopped sessions (revoked key, suspended Org, removed origin, erasure, missing exercise)             | Create: fix credentials. Iframe: create a new session and reopen                                            |
|  403 | `FORBIDDEN`, `ENVIRONMENT_NOT_ALLOWED`, `PRODUCTION_ACCESS_REQUIRED`                                                                                                                      | Embed sessions are disabled for this tier, API key lacks `writing.exercise`, key is not allowed in this Environment, or Production quota is `0` on a new-exercise create                                                                                                  | Check key scope and Environment, use Sandbox, or ask AIHUB to enable access                                 |
|  404 | `NOT_FOUND` (empty body on entry load)                                                                                                                                                    | On `exercise_id` create: unknown, invalid, or foreign exercise. On `/embed/writing-micro/v1/`: missing/unregistered `e` or `parent`, or missing bundle. On question image: invalid number, no image, external/disallowed/wrong-env/revoked image, or missing object       | Check `exercise_id` and learner owner; verify registered origin; iframe shows a placeholder for missing art |
|  409 | `IDEMPOTENCY_CONFLICT`, `WRITING_SESSION_CONFLICT`, `WRITING_GENERATION_IN_PROGRESS`, `WRITING_SESSION_RESTART_REQUIRED`                                                                  | Reused key with a different body or an identical request still in flight (create, submit, or grade); Sandbox session bound to a paused upstream; or practice-session conflict                                                                                             | Wait for `Retry-After` if retryable and resend same key/body; otherwise use a new key or session            |
|  429 | `RATE_LIMITED`, `CONCURRENCY_LIMIT`, `QUOTA_EXCEEDED`                                                                                                                                     | Organization, API-key, Sandbox, per-session, image, retry-budget, 5-grades/24h, or 20-attempts/24h limit hit; too many concurrent graded calls; or monthly quota exhausted                                                                                                | Honor `Retry-After` / `retry_after_ms`; wait before retrying                                                |
|  502 | `AI_SERVICE_ERROR`, `AI_SERVICE_CONTRACT_VIOLATION`                                                                                                                                       | Provider error, or unexpected response shape (for example score outside 1–10 or empty comment on grade). Grade failures do not consume the 5/24h limit or quota                                                                                                           | Retry `AI_SERVICE_ERROR` only when `retryable` is true; report contract violations with `request_id`        |
|  503 | `AI_SERVICE_THROTTLED`, `AI_SERVICE_UNAVAILABLE`, `DATABASE_UNAVAILABLE`, `REDIS_UNAVAILABLE`, `SERVICE_OVERLOADED`, `WRITING_CHART_STORAGE_UNAVAILABLE`, `IDENTITY_PROVIDER_UNAVAILABLE` | Upstream, database, Redis, identity provider, or chart storage unavailable, saturated load shedding on graded calls, or too many simultaneous iframe requests queued past the wait bound                                                                                  | Retry with backoff after `Retry-After` / `retry_after_ms`                                                   |
|  504 | `AI_SERVICE_TIMEOUT`                                                                                                                                                                      | New-exercise creation (45 s) or writing grade (20 s) exceeded its budget. Unbilled unless background completion finishes                                                                                                                                                  | Retry with the same `Idempotency-Key` and body after backoff                                                |
|  500 | `INTERNAL_ERROR`                                                                                                                                                                          | Unexpected server fault (`retryable: false`)                                                                                                                                                                                                                              | Do not retry automatically; report with `request_id`                                                        |

Note: if you pass `mode=session` to `/embed/writing-micro/v1/` on a tier where
session mode is disabled, AIHUB still returns `200` with `connect-src 'none'`
(relay-mode policy), so the browser blocks the iframe's session requests.

### Advanced: postMessage relay mode

Use relay mode when you serve the iframe under your own domain through a reverse
proxy, or when you want every AIHUB API call to stay on your backend. In relay
mode the iframe holds no credential and sends `connect-src 'none'`, so the
browser blocks all direct network calls from the frame.

#### Entry URL and reverse proxy

Open:

```text
https://<host>/embed/writing-micro/v1/?e=<embed_id>&parent=<origin>
```

Do not include `mode=session` or `#token=...`.

If you serve the iframe through a reverse proxy on your own domain:

- Register your parent page's origins with AIHUB as usual.
- Forward AIHUB's `Content-Security-Policy` (`frame-ancestors`) unchanged.
- Do not add `X-Frame-Options`.
- Check `event.origin` against your iframe's origin, not AIHUB's.

#### Message envelope and checks

Every message in both directions uses this JSON envelope:

```json
{
  "protocol": "wispace-micro",
  "version": 1,
  "type": "ready",
  "message_id": "550e8400-e29b-41d4-a716-446655440000",
  "correlation_id": "optional-parent-or-iframe-message-id",
  "revision": 0,
  "payload": {}
}
```

- Check `event.origin` equals the exact expected origin and `event.source`
  equals the iframe's `contentWindow` (or `window.parent` inside the frame).
- Always pass an explicit `targetOrigin` to `postMessage`, including `ready`.
- Keep serialized UTF-8 payloads at or below **256 KiB**. Oversized,
  malformed, and unknown-type messages are dropped silently.
- Increment `revision` on each `init`. The iframe drops messages for older
  revisions.
- Match `grade.result` and `attempt.submit.result` to their request using
  `correlation_id` set to the request's `message_id`.
- Each `grade.request` and `attempt.submit.request` carries a fresh UUID
  `idempotency_key`. Persist it as pending on your backend before calling AIHUB,
  and send the same key on retry after a `retryable: true` `error` (the iframe
  reuses its key only for an unchanged retry after a retryable `error`, with no
  durable browser storage).
- Breaking changes will move to `version: 2`, with both versions supported
  during migration. Within version 1, message types are only added.

#### Messages

| Direction        | Type                     | Payload                                                                                                                                                                                                                       |
| ---------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Iframe to parent | `ready`                  | `{}`. Sent once on load in relay mode only (never sent in session mode).                                                                                                                                                      |
| Parent to iframe | `init`                   | Practice-session exercise: `{ meta, exercise, planned_types }`. Standalone Long Writing: `{ variant: "standalone", exercise_id, meta, exercise, attempts }` (only `long_writing` may use it; bundles before 1.1.0 ignore it). |
| Iframe to parent | `grade.request`          | `{ exercise_id?, question_no, user_answer, idempotency_key }`.                                                                                                                                                                |
| Parent to iframe | `grade.result`           | `{ question_no?, score, comment }` (also accepted wrapped in `{ result: ... }`). Formatted bold, italic, and flat lists render from bundle 1.1.1; feedback stays under its question after submit from 1.1.2.                  |
| Iframe to parent | `attempt.submit.request` | `{ exercise_id?, answers, idempotency_key }`. Answer shapes match `POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` above.                                                                                   |
| Parent to iframe | `attempt.submit.result`  | `{ attempt_id, status, correct_count?, total?, aggregate?, server_receipt_time? }` (also accepted wrapped in `{ result: ... }`).                                                                                              |
| Parent to iframe | `error`                  | `{ code, retryable, retry_after_ms }` (`retry_after_ms` in milliseconds, or `null`).                                                                                                                                          |
| Iframe to parent | `error`                  | Sent only when the parent sends a `version` other than `1`: `{ code: "UNSUPPORTED_VERSION", retryable: false, retry_after_ms: null }`, with `correlation_id` set to the rejected `message_id`.                                |
| Iframe to parent | `resize`                 | `{ width, height }`. Resize the iframe container to fit.                                                                                                                                                                      |
| Iframe to parent | `attempt.completed`      | Session mode only: `{ exercise_id, attempt_id }`. Hint to refresh from your backend; never sent in relay mode.                                                                                                                |

In session mode, the iframe ignores **all** parent messages (`init`, results,
and errors included) and sends only `resize` and `attempt.completed`.

#### Fields to remove before sending `init`

AIHUB's API-key exercise routes return full answer keys so your backend can
store or inspect them. Before sending `init` to the browser, strip:

- `correct` from every question (for objective questions this holds the answer
  key; for writing questions it holds `sample_answer`, `ai_grading_rubric`, and
  `note`).
- `explanation` from every question.
- Any `sample_answer`, `ai_grading_rubric`, or `note` fields if present anywhere
  else in your payload.

#### Field mapping from AIHUB responses

| AIHUB route                                                        | `postMessage` target         | Mapping                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v2/ielts/writing/practice-exercises/{exercise_id}/grades`   | `grade.result`               | Rename `data.feedback` to `comment`. Copy `data.score` (and optionally `data.question_no`).                                                                                                                                                                                        |
| `POST /v2/ielts/writing/practice-exercises/{exercise_id}/attempts` | `attempt.submit.result`      | Flatten `data.verified_score.correct_count` and `data.verified_score.total` to top-level `correct_count` and `total` (objective), or `data.verified_score.aggregate` to top-level `aggregate` (writing). Include `data.attempt_id`, `data.status`, and `data.server_receipt_time`. |
| `GET /v2/ielts/writing/practice-exercises/{exercise_id}/attempts`  | `init.attempts` (standalone) | Pass newest first as `{ attempt_id, status, aggregate, server_receipt_time }`, mapping `verified_score.aggregate` to `aggregate` (`null` when unverified). Unknown fields are dropped.                                                                                             |

Answer formats follow the attempt route described in
[Creating and grading Writing exercises](#creating-and-grading-writing-exercises):
`"A"`–`"D"` for single choice, distinct letter sets for multiple choice, exact
option text for `choose_from_list`, one string per `gap_filling` question,
UTF-16 `{ start, end }` spans for `annotation`, and option-position letters
(continuing past `"D"`) for `reorder`.

#### Image restriction

- **Relay mode:** The frame CSP sets `img-src 'self' data:; connect-src 'none'`.
  The bundle only accepts `data:image/...` URLs and relative paths on the
  iframe's own origin. External `question_image` URLs (including
  `https://s3.wispace.app/...`, unless your iframe is served from that origin)
  are blocked and render `"Image unavailable."`. Proxy images through your
  iframe origin as relative paths, or send inline `data:image/...` URLs within
  the 256 KiB message cap.
- **Session mode:** External `question_image` URLs are never sent or fetched.
  When a question has `has_image: true`, the iframe loads
  `GET /embed/writing-micro/v1/session/questions/{question_no}/image` with its
  session token and displays it as a `data:` URL. AIHUB serves only JPEG, PNG,
  or WebP images up to 10 MiB from its own chart bucket for that Environment
  (excluding revoked charts) or single-segment 16-character lowercase hex keys
  from the shared public `ielts-task1` bucket. Anything else returns `404` and
  shows a placeholder without blocking answers.

---

## 5. The response envelope

Every successful grading response has the same shape:

```json
{ "data": {}, "meta": {} }
```

`data` is the operation's own contract. Grading responses share these `meta`
fields:

| Field                        | Meaning                                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request_id`                 | AIHUB's id for this request. **Quote it in any support request**                                                                                                        |
| `correlation_id`             | Echoed from your `X-Correlation-Id` header, if you sent one                                                                                                             |
| `service`, `operation`       | What ran                                                                                                                                                                |
| `timing.downstream_ms`       | Elapsed time for the downstream HTTP call, including network time                                                                                                       |
| `timing.gateway_overhead_ms` | AIHUB time outside downstream HTTP within `total_ms`; excludes usage-record persistence                                                                                 |
| `timing.total_ms`            | From ingress until the grading result is ready; includes parsing, authentication, identity, rate limits, quota, and gateway work, but excludes usage-record persistence |

These values describe gateway processing time, not client-observed end-to-end
latency. `total_ms` is sampled before AIHUB writes the usage record; measure the
HTTP response at your client if you need the full time until the response is
received.

Send `X-Correlation-Id` with your own trace id to stitch your logs to ours.

Unknown fields in a request body are rejected rather than ignored, so a typo
fails loudly instead of being silently dropped.

### Collection pagination

The Organization membership list (`GET /v1/organizations/{organization_id}/members`)
and open invitation list (`GET /v1/organizations/{organization_id}/invitations`)
are paginated using `limit` and `cursor` query parameters:

- `limit` (optional integer): maximum items per page, from 1 to 500, default 100.
  Values outside this range are rejected with `400 INVALID_REQUEST` rather than clamped.
- `cursor` (optional string): an opaque continuation token returned as `data.next_cursor`
  from a previous page.

Both responses return `data.next_cursor`: a non-empty string when more rows
exist, and `null` on the last page. To fetch all items, continue querying with
`cursor=<next_cursor>` until `data.next_cursor` is `null`.

```json
{
  "data": {
    "invitations": [],
    "next_cursor": "eyJ2IjoxLC..."
  },
  "meta": {
    "request_id": "req_01J00000000000000000000000"
  }
}
```

The Organization roster (`GET /v1/organizations/me/members`) follows the same
`limit` and `cursor` convention with two differences:

- A page holds whole Organizations, ordered by `organization_id`, and `limit` is
  capped at 100 (default 100). It never splits one Organization across pages.
- Each Organization lists only its first 100 active members, ordered by username.
  `member_count` is the total number of active members; when it is larger than
  the length of `members`, read the rest from
  `GET /v1/organizations/{organization_id}/members`, which owners and admins can
  call.

A cursor is bound to the user who received it. A traversal is a live read:
membership is checked again on every page. The roster rejects query parameters
other than `limit` and `cursor` with `400 INVALID_REQUEST`.

Rules that hold for every collection route:

- Where a response carries `data.next_cursor`, the array beside it is one page,
  not the whole collection. Follow `next_cursor` until it is `null`, and treat a
  response without `next_cursor` as the last page.
- Send only the query parameters a route documents. A route answers
  `400 INVALID_REQUEST` to any other, including on routes that once ignored them.
- `GET /v1/organizations/{organization_id}/api-keys` lists only active
  customer keys and is paginated: follow `data.next_cursor` until it is
  `null`. Self-serve key creation stops at 50 customer keys per
  Organization; keys an operator issues for you can take the total higher,
  and every one of them is reachable by following the cursor.

A cursor represents a position in the collection order and never conveys authorization:
caller permissions, tenant scope, and Organization active status are re-evaluated on
every request. The cursor is bound to the Organization ID (and to the `status` filter for
memberships); supplying a cursor issued for another Organization or different filter
refuses the request with `400 INVALID_REQUEST`.

Collection traversals are live reads, not point-in-time snapshots. Rows inserted before
the current cursor position appear only after restarting the traversal from the beginning,
and rows deleted, expired, or modified between requests may disappear from subsequent
pages. Any row that remains unchanged throughout traversal is returned exactly once.

---

## 6. Idempotency

Writing grading can take up to a minute and may consume your plan's usage
allowance. For Writing, `Idempotency-Key` makes a retry safe: the same key
returns the stored result instead of grading again. The synchronous Speaking
routes have no idempotency support; see [Retrying Speaking safely](#retrying-speaking-safely)
before you retry one.

- Generate one key per logical submission — a UUID works.
- Reuse the **same** key when retrying that submission. A new key means a new
  grading run and consumes another request allowance. Sandbox requests are
  free to the customer but use the Sandbox dispatch allowance.
- Keys are scoped to your organization, environment (`sandbox` or
  `production`), and the operation — reusing the same `Idempotency-Key` across
  Sandbox and Production runs independently in each environment rather than
  replaying the other environment's stored result. Records are kept for 24
  hours.
- Pre-existing Production records continue to replay across the environment-scoping
  rollout. Pre-existing Sandbox records written before environment scoping took
  effect no longer match the Sandbox scope and age out over the 24-hour
  retention window; retrying such a pre-upgrade Sandbox key runs as a fresh
  request rather than replaying Production or returning a conflict.
- Same-key retries share an Organization-wide rolling 60-second budget across
  all API keys and AIHUB instances: at most 10% of first attempts, with a
  minimum of one retry. If the budget is spent, AIHUB returns `429 RATE_LIMITED`
  with `Retry-After`; wait before repeating.
- A replayed response carries the header `Idempotent-Replay: true` and
  `timing.downstream_ms: 0`.

Internal XFetch cache reads coalesce identical in-flight loads within one AIHUB
process. With K processes, up to K loaders for the same cache key may run at
once; this cache behavior does not change grading or quota limits.

At exhausted Production monthly quota, an admitted retry with the same key and
body still returns a completed Writing result without grading, billing, or
consuming another quota unit. The retry budget refusal takes precedence. New
keys, in-flight requests, and a reused key with a different body do not bypass
the exhausted quota. If AIHUB cannot check for the stored result, it answers
retryable `503 DATABASE_UNAVAILABLE`. Retry with the same key and body after
`Retry-After`.

Reusing a key with a **different** body returns `409 IDEMPOTENCY_CONFLICT`.
That is deliberate: silently returning the earlier result for a different
essay would be worse than an error.

If an identical request is already in flight, the second request returns
`409 IDEMPOTENCY_CONFLICT` immediately; AIHUB does not hold the connection open.
That refusal is `retryable` and carries `retry_after_ms` and `Retry-After`:
wait, then retry with the same key and identical body. A successful first
attempt is returned as a replay. A different body is never retryable and carries
no hint.

Client errors are not stored. If a request fails validation, you may fix the
body and reuse the same key. Retry admission runs before body validation, so a
validation error can count as a keyed first attempt or a same-key repeat. The
low-volume allowance still permits one repeat; further same-key corrections
can receive `429 RATE_LIMITED`. A same-key request admitted before a later
`QUOTA_EXCEEDED` or `CONCURRENCY_LIMIT` refusal also consumes its repeat slot.
Honor `Retry-After` before repeating.

An API key is checked once, when a request arrives. A request admitted before
its key expired or was revoked runs to completion and is billed once; it is not
cut off part way. If you lose that response and the key has since expired, a
retry with the old key is refused with `401 UNAUTHORIZED` before AIHUB looks up
the stored result. Retry with another active key of the same organization,
allowed in the same environment, sending the same `Idempotency-Key`, the same
body, and the same `X-User-Identity` user. If you omitted the header on the
original request, omit it again to get the same generated identity. Within
24 hours AIHUB replays the stored result without grading or billing again. The stored result is keyed by organization, environment, operation, and `Idempotency-Key`, not by the API key that made the request.

### Retrying Speaking safely

Two things decide what a Speaking retry costs you. AIHUB bills only a
completed grading. When your connection closes first, AIHUB cancels its own
call to the AI Service and bills nothing. The AI Speaking service, however,
has no idempotency key, so AIHUB cannot tell whether it had already finished
the work. Never assume a retry leaves the AI Service untouched.

| Route                                     | `Idempotency-Key` | How to retry safely                                                                                                                                                                                                            |
| ----------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v2/ielts/speaking/grading-jobs`    | Optional          | Within 24 hours, resend with the same key and identical body: the original job is returned and graded once, and billed once. A different body answers `409 IDEMPOTENCY_CONFLICT`. After 24 hours, the key can create a new job |
| `POST /v2/ielts/speaking/parts/grade`     | Ignored           | Look the result up first: `GET /v2/ielts/speaking/parts/{part_result_id}` with the ID you sent. Use the result if it exists. Repost with the **same** ID only after a `404`                                                    |
| `POST /v2/ielts/speaking/tests/grade`     | Ignored           | Look the result up first: `GET /v2/ielts/speaking/tests/{test_id}`. Use the result if it exists. Repost with the **same** `test_id` only after a `404`                                                                         |
| `POST /v2/ielts/speaking/questions/grade` | Ignored           | A retry grades and bills again. When you need a retry-safe single-question grade, upload the audio and use an async grading job instead                                                                                        |
| `POST /v1/ielts/speaking/grading`         | Ignored           | A retry grades and bills again. `/v1` is deprecated; move to the async grading job                                                                                                                                             |
| `POST /v1/ielts/speaking/grading-json`    | Ignored           | A retry grades and bills again. It retires with `/v1`; move to the async grading job                                                                                                                                           |

Look a Part or Test result up only after your first request has ended: your
client timed out or closed the connection. A `GET` is never billed.
`GET /v2/ielts/speaking/parts/{part_result_id}` and `/tests/{test_id}` return a
result only when that first request completed and was billed. In that case,
reading it costs nothing more. After a `404` your first request was not billed,
so reposting it is billed once.

The AI Service may still have aggregated the first request on its side. For a
Test it then keeps the latest result. How it treats a repeated
`part_result_id` is not yet verified.

AIHUB still bills a completed synchronous Speaking grading whose response could
not be fully sent to you. The window between the AI Service's answer and the
end of the response is short, and AIHUB counts every such response.

---

## 7. Timeouts and cancellation

Writing grading on `/v1` has a 60-second AIHUB budget. **Set your client timeout
to at least 90 seconds** for `/v1` Writing `/grade` calls. `/v2` Writing grading
has a 125-second budget; set at least 160 seconds there. Speaking `/v1` grading
has a 60-second budget; set at least 90 seconds for
`/v1/ielts/speaking/grading` and `/v1/ielts/speaking/grading-json`.

Speaking `/v2` question grading has a 300-second budget; set at least 330 seconds
for `/v2/ielts/speaking/questions/grade`. Part and Test grading each have a
120-second budget; set at least 150 seconds for those routes. The question
budget includes the inbound audio upload, so large or slow uploads consume the
time available for provider grading. Use the stored-audio grading-job flow
when that synchronous window is not suitable. A client timeout equal to the
AIHUB budget is unsafe because connection setup and response transfer also
consume time.

AIHUB's per-operation budget is a single clock: it is set when the request
arrives and is consumed as the request travels. It does not restart at any
layer.

If you disconnect early, AIHUB cancels the downstream call rather than letting
it finish for nobody — with one Writing exception. If the Writing request
carried an `Idempotency-Key` and the timeout was ours, the AI service is allowed
to finish in the background and its result is stored. You will get `504`, and
retrying with the same key returns the finished result. What you pay: the `504`
itself is free, and the grading that finished is billed **once**, when it
finishes, whether or not you ever fetch it; it counts once toward your monthly
quota at the same moment. Retries that return it are free, however many there
are. Speaking has no such replay guarantee.

### Billing month

A request is billed in the **UTC** calendar month in which AIHUB finished
handling it. For a customer in Vietnam (UTC+7), October's bill therefore starts
at 07:00 on 1 October and ends at 06:59:59 on 1 November, local time. Only
successful Production requests are billed; failures, replays, and Sandbox calls
are not.

### Monthly request quota

A new Self-serve Organization starts with a Production monthly request quota of
`0`, which means no Production access: every Production graded request answers
`403 PRODUCTION_ACCESS_REQUIRED` (`retryable: false`) until AIHUB enables it.
Sandbox grading is unaffected, so build and test there first, then contact
AIHUB to enable Production access. This refusal is separate from an exhausted
quota and is never retried automatically.

When your Organization has a monthly request quota, AIHUB refuses graded
requests with `429 QUOTA_EXCEEDED` once the month's usage reaches it. That
refusal protects you and AIHUB on a best-effort basis. Requests already in
flight when you reach the quota, and a grading that finishes in the background
after a `504`, can still complete, so a small number of requests can be served
past the quota.

What that means for your bill depends on whether your agreement includes a
**hard stop**:

- **With a hard stop**, you are never billed for more requests in a UTC month
  than your quota. Anything served past it appears on your statement as served
  over quota and is not billed. If AIHUB cannot verify your quota, for example
  during a Redis outage, it refuses graded requests with a retryable
  `503 REDIS_UNAVAILABLE` instead of serving them unverified.
- **Without a hard stop**, every successful Production request is billed. If
  AIHUB briefly cannot verify your quota, it may keep serving your graded
  requests, and those requests are billed.

Your quota and hard stop are terms of your agreement. Only AIHUB changes them;
contact AIHUB to change either.

---

## 8. Errors

Every error has the same shape, and never leaks stack traces, internal URLs,
or database messages:

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "Rate limit exceeded",
    "request_id": "req_01M23NT8MJW22AYX6FVT17F5XF",
    "retryable": true,
    "retry_after_ms": 2000
  }
}
```

**Branch on `code`, never on `message`.** Messages may be reworded; codes are
part of the contract. `retryable` tells you whether a retry can possibly help,
so you do not have to infer it from the status.

`retry_after_ms` is present only when AIHUB knows how long to wait. Every
response that carries it also carries a `Retry-After` header with the same wait
in whole seconds, rounded up, so a standard HTTP client or retry library can
read it.

These are all the refusals that can carry a hint. A code outside the table never
does: `AI_SERVICE_TIMEOUT` carries none, so use your own backoff there. A row marked "when" carries the hint only in that case, so
read the field when present and fall back to your own backoff when it is
missing. A hint that AIHUB spreads with random jitter arrives with a different
value for each client, so clients refused at the same moment are not all told to
come back at the same instant:

| Refusal                                                                                  | `retry_after_ms`                                                                                                                                               |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RATE_LIMITED` (Organization or Sandbox API-key rate)                                    | Until the exhausted Organization or Sandbox key window resets, plus 0–999 ms                                                                                   |
| `RATE_LIMITED` (same-key retry budget)                                                   | 60 s, plus 0–999 ms                                                                                                                                            |
| `RATE_LIMITED` (API key authentication failures)                                         | 5 minutes: the window of 20 failures                                                                                                                           |
| `RATE_LIMITED` (Signed User Assertion verification failures)                             | Until the API key's 60-second failure window resets                                                                                                            |
| `RATE_LIMITED` (when account sign-in, verification, or password recovery knows the wait) | Until the longest exhausted window resets; without a known wait, neither the field nor `Retry-After` is sent                                                   |
| `RATE_LIMITED` (when an Organization invitation knows the wait)                          | Until the exhausted window resets (15 minutes or 24 hours); without a known wait the field is absent                                                           |
| `RATE_LIMITED` (Bearer Request Rate Limit)                                               | 120 requests per 60 seconds per User Account; until that 60-second window resets                                                                               |
| `RATE_LIMITED` (identity configuration saves)                                            | 10 saves per 15 minutes per User Account; until that 15-minute window resets                                                                                   |
| `RATE_LIMITED` (Writing chart uploads)                                                   | 1 hour, the whole rolling window                                                                                                                               |
| `CONCURRENCY_LIMIT`                                                                      | 500–999 ms                                                                                                                                                     |
| `CONCURRENCY_LIMIT` (Speaking upload ceiling)                                            | 1000–1999 ms                                                                                                                                                   |
| `IDEMPOTENCY_CONFLICT` (request in flight)                                               | 2000–2999 ms                                                                                                                                                   |
| `WRITING_GENERATION_IN_PROGRESS`                                                         | Writing's `Retry-After` when valid; absent when missing or malformed                                                                                           |
| `QUOTA_EXCEEDED`                                                                         | Until the next UTC month starts (can be weeks), plus a fixed 0–10 minute offset                                                                                |
| `REDIS_UNAVAILABLE`                                                                      | 1000–1999 ms                                                                                                                                                   |
| `DATABASE_UNAVAILABLE`                                                                   | 1000–1999 ms                                                                                                                                                   |
| `AVATAR_STORAGE_UNAVAILABLE`                                                             | 1000–1999 ms                                                                                                                                                   |
| `SPEAKING_AUDIO_STORAGE_UNAVAILABLE`                                                     | 1000–1999 ms                                                                                                                                                   |
| `WRITING_CHART_STORAGE_UNAVAILABLE`                                                      | 1000–1999 ms                                                                                                                                                   |
| `AUTH_ARGON2_CAPACITY`                                                                   | 1000–1999 ms                                                                                                                                                   |
| `EMAIL_DELIVERY_BACKLOGGED`                                                              | The time the oldest waiting email has left before its link expires, between 30 seconds and 15 minutes, plus 0–999 ms                                           |
| `IDENTITY_PROVIDER_UNAVAILABLE` (when the JWKS source failed or is in a cooldown)        | The remaining cooldown (30 s after a cold failure), plus 0–999 ms; absent for any other cause, such as the identity configuration store or replay-marker Redis |
| `AI_SERVICE_UNAVAILABLE` (when the circuit breaker refuses a request)                    | The remaining 30 s cooldown while the breaker is open, or a 1 s base while a recovery probe is running, plus 0–999 ms in either case                           |
| `AI_SERVICE_ERROR` (when the AI service answered `503` with its own `Retry-After`)       | That wait, read from the AI service's `Retry-After`; absent for any other status                                                                               |
| `AI_SERVICE_THROTTLED` (when the AI service answered `429` with its own `Retry-After`)   | That wait, read from the AI service's `Retry-After`; absent when the AI service sent none                                                                      |
| `AUDIO_UNREADABLE` (when the AI service answered `503` with its own `Retry-After`)       | The same wait. The refusal stays `retryable: false`: send a new recording, not the same file again                                                             |
| `SERVICE_OVERLOADED`                                                                     | 1000–1999 ms; the AI Services were saturated and AIHUB refused the request before reading its body                                                             |

Every row with a hint also sends `Retry-After`. The header and the field never
disagree: the header is the field rounded up to whole seconds.

The Bearer Request Rate Limit also covers `/openapi.json`, `/openapi/:document` and `/docs`.

Both budgets follow the User Account across Organizations and tokens. Authenticated
attempts count even when authorization, validation, or a conflict later refuses
them, or idempotency returns a replay. The identity configuration save budget
also counts malformed bodies, path parameters, and conditional headers before
any JWKS resolution or fetch. Rejected credentials spend neither budget. While
Redis is unavailable, the same limits apply per serving process through bounded
local counters.

Outage refusals carry a spread hint too. Honour it rather than retrying on a
fixed interval: clients that all retry one second after an outage arrive
together and can overload a dependency that has just recovered.

The quota offset is fixed per Organization, so Organizations stopped by their
quota do not all return at 00:00 UTC on the 1st. A quota refusal is `retryable`,
but only after that wait, so do not spend retry attempts on it.

`RETRY_BUDGET_UNAVAILABLE` is not in the table because AIHUB no longer returns
it; a Redis failure while checking graded admission is `REDIS_UNAVAILABLE`.

The table below covers the customer-facing AI grading operations. It does not
try to list every error from account, Organization, or other control-plane
routes. Signed identity configuration has additional setup errors in the
separate table below.

| HTTP | Code                               | What happened                                                                                                                                                                                                | What to do                                                                                                         |
| ---: | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
|  400 | `INVALID_REQUEST`                  | Body failed validation, or carried an unknown field                                                                                                                                                          | Fix the request. Retrying is pointless                                                                             |
|  401 | `UNAUTHORIZED`                     | Missing, unknown, revoked, or expired API key                                                                                                                                                                | Check the credential                                                                                               |
|  401 | `USER_IDENTITY_REQUIRED`           | A request omitted `X-User-Identity` where the header is required                                                                                                                                             | Send `X-User-Identity`                                                                                             |
|  401 | `INVALID_USER_IDENTITY`            | Declared User ID breaks the rule, or the Signed User Assertion failed verification or was already used                                                                                                       | Declared: fix the value. Signed: mint a fresh assertion; check issuer, `kid`, and JWKS                             |
|  403 | `FORBIDDEN`                        | Key lacks the scope for this operation                                                                                                                                                                       | Ask your Organization owner or AIHUB support to enable the scope and issue an appropriate key                      |
|  403 | `ENVIRONMENT_NOT_ALLOWED`          | Key is not valid for this environment                                                                                                                                                                        | Use the key issued for that environment                                                                            |
|  403 | `PRODUCTION_ACCESS_REQUIRED`       | The Organization has no Production access (its monthly request quota is `0`; a new Self-serve Organization starts this way, `retryable: false`)                                                              | Grade in Sandbox, or contact AIHUB to enable Production access                                                     |
|  404 | `NOT_FOUND`                        | No such route, or a method the route does not accept; a v2 stored-result ID is unknown or belongs to another End-User                                                                                        | Check path and method; for v2 reads, verify the ID and User Identity                                               |
|  409 | `IDEMPOTENCY_CONFLICT`             | Writing reused a key with a different body, or an identical Writing request is still running                                                                                                                 | Different body: use a new key; in-flight request: wait for `Retry-After`, then retry the same key and body         |
|  409 | `WRITING_SESSION_CONFLICT`         | A Writing practice-session request changes the selected error or task, or skips beyond the next unplanned exercise                                                                                           | Use the session's original task and error code and request an index within the plan or the next index              |
|  409 | `WRITING_GENERATION_IN_PROGRESS`   | Writing is generating the requested practice-session exercise (`retryable: true`)                                                                                                                            | Honor `Retry-After` when present, then retry the same session, key and body                                        |
|  409 | `WRITING_SESSION_RESTART_REQUIRED` | A Sandbox practice session is assigned to Writing Dev while Dev dispatch is paused                                                                                                                           | Start a new session with a new UUID and idempotency key                                                            |
|  410 | `API_VERSION_RETIRED`              | The URI names a retired Public API major (`retryable: false`); a known route names `details.successor` or a null successor with `client_impact`, and an unknown method or path names the major documentation | Follow the published successor or client impact                                                                    |
|  413 | `PAYLOAD_TOO_LARGE`                | Request body exceeded the operation's limit                                                                                                                                                                  | Reduce the essay or audio size to fit the route limit                                                              |
|  422 | `AUDIO_UNREADABLE`                 | The Speaking audio could not be decoded (`retryable: false`)                                                                                                                                                 | Check the file is a real recording in a supported format, then send a new one; resending the same file fails again |
|  429 | `RATE_LIMITED`                     | Organization request rate, Sandbox API-key rate, Organization same-key retry budget, or API-key authentication failures exceeded (20 failed key attempts from one address in 5 minutes)                      | Wait for `Retry-After` (the same wait as `retry_after_ms`) before retrying                                         |
|  429 | `CONCURRENCY_LIMIT`                | Too many requests in flight at once                                                                                                                                                                          | Reduce parallelism; retry after `Retry-After` (500–999 ms)                                                         |
|  429 | `QUOTA_EXCEEDED`                   | Monthly quota exhausted                                                                                                                                                                                      | Wait for the reset or contact AIHUB about your quota                                                               |
|  502 | `AI_SERVICE_ERROR`                 | AI service returned an error, including a request timeout it asks you to repeat                                                                                                                              | Retry later if `retryable` is true                                                                                 |
|  502 | `AI_SERVICE_CONTRACT_VIOLATION`    | AI service returned an unexpected shape                                                                                                                                                                      | Do not retry. Report it with the `request_id`                                                                      |
|  503 | `AI_SERVICE_THROTTLED`             | AI service is throttling                                                                                                                                                                                     | Wait for `Retry-After` when present, otherwise back off and retry                                                  |
|  503 | `AI_SERVICE_UNAVAILABLE`           | AI service unreachable or not accepting requests                                                                                                                                                             | Retry with backoff                                                                                                 |
|  503 | `EMAIL_DELIVERY_BACKLOGGED`        | The email queue is too far behind to deliver a link before it expires (registration, resend, password recovery, invitation)                                                                                  | Retry after `retry_after_ms`; the refused request created nothing and used no rate limit                           |
|  503 | `DATABASE_UNAVAILABLE`             | AIHUB's database could not be reached, did not answer in time, or timed out a statement                                                                                                                      | Retry with backoff; observe `retry_after_ms` and `Retry-After` when present                                        |
|  503 | `IDENTITY_PROVIDER_UNAVAILABLE`    | AIHUB could not read identity configuration, load public keys, or confirm the single-use assertion marker in Redis                                                                                           | Follow the identity mode; signed mode needs a fresh assertion. Check JWKS reachability. The API key is fine        |
|  503 | `REDIS_UNAVAILABLE`                | AIHUB could not safely enforce a rate limit, check graded admission, or acquire/release its concurrency permit                                                                                               | Retry after `retry_after_ms`; AIHUB does not admit using local rate-limit counters                                 |
|  503 | `SERVICE_OVERLOADED`               | The AI Services were saturated, so AIHUB refused a low-priority request before reading its body                                                                                                              | Retry after `Retry-After`; a `critical` route such as sign-in still answers                                        |
|  503 | `RETRY_BUDGET_UNAVAILABLE`         | Reserved: AIHUB no longer returns this code; a Redis failure while checking graded admission is `REDIS_UNAVAILABLE`                                                                                          | If you handle it, treat it as `REDIS_UNAVAILABLE`: retry after `retry_after_ms`                                    |
|  504 | `AI_SERVICE_TIMEOUT`               | Grading exceeded the budget                                                                                                                                                                                  | Writing: same `Idempotency-Key`; Speaking: see [Retrying Speaking safely](#retrying-speaking-safely)               |
|  500 | `INTERNAL_ERROR`                   | Fault on our side; always `retryable: false`                                                                                                                                                                 | Do not retry automatically. Report it with the `request_id`                                                        |

When an authenticated request fails body validation, `error.details` maps the
JSON Pointer of each invalid field to a reason, for example
`{ "/essay": "Expected string" }`. It lists at most 50 fields and 8 KiB. When
more fields failed, `details` also has the key `truncated`: fix the listed
fields and send the request again. A pointer longer than 512 characters is
returned with `*` in place of names the contract does not declare. Read these
reasons while debugging; do not match on their text.

### Signed identity configuration errors

These errors apply when an Organization owner calls
`PUT /v1/organizations/{organization_id}/identity-config`. Common malformed
request errors use `INVALID_REQUEST` from the table above.

| HTTP | Code                                    | What happened                                                                                                             | What to do                                                                                                                                           |
| ---: | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
|  400 | `IDENTITY_JWKS_URL_UNSAFE`              | The configured JWKS URL is not an allowed public HTTPS URL on port 443                                                    | Use a publicly reachable HTTPS URL on port 443; other ports and private or local addresses are rejected                                              |
|  400 | `IDENTITY_JWKS_INVALID`                 | The supplied JWKS is malformed, has no usable supported key, exceeds 16 public keys, or a fetched document exceeds 64 KiB | Validate the JWKS; keep it at or below 16 public keys and 64 KiB, and ensure the key you select has a unique `kid`                                   |
|  401 | `AUTH_USER_ACCESS_TOKEN_REQUIRED`       | The Bearer User Access token is missing                                                                                   | Sign in and send `Authorization: Bearer <AIHUB_USER_ACCESS_TOKEN>`                                                                                   |
|  401 | `AUTH_USER_ACCESS_TOKEN_INVALID`        | The User Access token is invalid, expired, or the account is not active                                                   | Sign in again to obtain a valid token                                                                                                                |
|  403 | `FORBIDDEN`                             | The caller is not an active Organization owner                                                                            | Ask an active owner to configure identity                                                                                                            |
|  409 | `ORGANIZATION_IDENTITY_ISSUER_CONFLICT` | Identity configuration conflicts with existing state                                                                      | Review the identity configuration and retry with a valid issuer                                                                                      |
|  412 | `PRECONDITION_FAILED`                   | `If-Match` or `If-None-Match` no longer describes the stored configuration                                                | Read the configuration again, merge your change, and resend with the new `ETag`                                                                      |
|  503 | `IDENTITY_JWKS_SOURCE_UNAVAILABLE`      | AIHUB could not fetch the configured remote JWKS source                                                                   | Check public reachability and TLS, then retry according to `retryable`                                                                               |
|  503 | `IDENTITY_CONFIG_CACHE_UNAVAILABLE`     | AIHUB could not clear cached identity configuration after saving                                                          | Read the current configuration with `GET /v1/organizations/{organization_id}/identity-config` before retrying; the write may already have been saved |

`IDENTITY_PROVIDER_UNAVAILABLE` on a grading request means AIHUB could not
read the Organization's identity configuration, use its JWKS source in signed
mode, or confirm a Signed User Assertion's single-use marker in Redis. A
configuration-store outage can affect either identity mode. It is a `503`, not
a `401`: the API key is not the problem, and regenerating it will not help.
In signed mode, retry with a fresh Signed User Assertion.

### Retry policy that works

- Retry only when `retryable` is `true`.
- Honour `Retry-After` when the response has one: never retry sooner.
- Add your own jitter on top of it, and use exponential backoff with full
  jitter when there is no hint — random between zero and the cap, not a fixed
  delay. Fixed delays make every client retry in lockstep and knock the service
  over again just as it recovers.
- Cap at two or three attempts.
- With Signed User Assertions, mint a fresh assertion with a fresh `jti` for
  every HTTP attempt, including retries. A request keeps its assertion
  consumed after later validation or dispatch failures, so never retry with the
  same assertion. Reuse the same `Idempotency-Key` for a retry of a supported
  operation such as Writing.
- Always resend the same `Idempotency-Key` when retrying a Writing grade; do not
  blindly retry Speaking. Follow
  [Retrying Speaking safely](#retrying-speaking-safely) instead.

Replay protection depends on ephemeral Redis state. If Redis loses marker data
through restart, restore, or flush, a still-valid assertion may be accepted
again during its remaining validity window. An attacker holding both an
assertion and a matching API key may also win its first-use race.

### When you cannot connect at all

If a connection to AIHUB times out before you receive any HTTP response, the
request may never have reached us. One known cause is your outbound IP address.
The network protection in front of AIHUB drops all traffic from addresses that
have a poor abuse reputation. AIHUB cannot switch it off or exempt an address.
Shared addresses, such as those of hosted CI runners and some cloud egress
ranges, are the most likely to be affected, because other users of the same
address shape its reputation.

Typical signs are a TCP connection timeout on port 443, with no TLS handshake
and no `request_id`, while the same call works from another network.

1. Find the public IP address your servers use for outbound traffic.
2. Look it up on [AbuseIPDB](https://www.abuseipdb.com/). Addresses with an
   abuse confidence score above 15% are currently blocked.
3. If it is above that, send AIHUB traffic from a different address, preferably
   a static one used only by you, or ask AbuseIPDB to review the score. A block
   can also end by itself once the score falls, but there is no fixed time.
4. If the score is low, or you cannot change the address, contact AIHUB support
   with the address, the hostname, and the UTC time of a failed attempt. There
   is no `request_id` for a connection that never arrived.

Retrying from the same address does not help while it is blocked.

### Rate-limit header fields

Responses from a rate-limited route, `429` refusals included, describe your
Organization's commercial per-minute allowance in the `RateLimit-Policy` and `RateLimit` fields of
[draft-ietf-httpapi-ratelimit-headers-11](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-ratelimit-headers-11):

```http
RateLimit-Policy: "organization";q=600;w=60
RateLimit: "organization";r=41;t=13
```

- `q` is your Organization's limit per window, and `w` the window: 60 seconds.
- The Organization allowance is shared across all its API keys, graded,
  upload, Sandbox, and job ingress, and AIHUB application instances.
- `r` is how many requests the Organization has left in the current window, and `t` the
  whole seconds until that window resets.
- Each Organization has a fixed one-minute window at its own stable offset, so
  different Organizations do not reset together. When `r` reaches `0`, a new
  window starts after `t` seconds.
- Sandbox retains a separate 5-RPM cap per API key. The headers still describe
  the Organization allowance, so a Sandbox request can be refused while `r`
  remains above `0`. `Retry-After` follows the exhausted scope's reset (the
  later reset if both are exhausted), adds 0–999 ms of jitter, and is never
  earlier than that reset.
- A `429` for the same-key retry budget or monthly quota also carries these
  fields. There `r` can be above `0`, because that refusal was not about the
  Organization per-minute rate.

The accepted multi-instance policy is to fail closed when Redis cannot verify
a rate-limit decision: AIHUB returns retryable `503 REDIS_UNAVAILABLE` with
`Retry-After` instead of applying a separate per-instance rate limit. The
implementation and two-process verification are tracked in [#1571](https://github.com/AiHub-Ecosystem/aihub-be/issues/1571).

The fields describe your Organization's shared allowance, not another
Organization's usage or the separate Sandbox key cap. They are advisory while
the draft is not final, so the syntax may change with a later revision. Use
them to slow down before you are refused. The monthly quota is not reported in
these fields; a route for reading quota usage is tracked in #150.

### Rate limit and concurrency are different problems

`RATE_LIMITED` counts requests per minute: **slow down**.

`CONCURRENCY_LIMIT` counts requests running at the same moment: **reduce
parallelism**. Your total per minute may be well within limits while thirty
essays grade simultaneously. The fix is a queue with a bounded worker pool,
not a longer delay.

You can also get `CONCURRENCY_LIMIT` below your own concurrency limit. While
several Organizations use the same AI Service, AIHUB divides its capacity
equally between them. A request over your share waits up to 2 seconds for a slot
and is then refused. Another Organization's burst therefore cannot use up your
share.

### Prioritized load shedding

When an AI Service cannot serve even an Organization that is within its share,
AIHUB refuses new grading requests immediately instead of queueing them all and
grading none. The refusal is `503
SERVICE_OVERLOADED`, `retryable: true`, with `Retry-After` and
`retry_after_ms`. It is decided from the route alone, before AIHUB reads the
request body, so it arrives in milliseconds and you can retry it safely: a
refused request created nothing and used no quota.

Routes fall into three tiers, and AIHUB sheds only the lowest one:

| Tier          | Routes                                                                                                                                                 | When it is refused                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| `critical`    | Account sign-in and sessions, MFA, password recovery, email verification, Organization and API-key management, Sandbox assertion minting, `GET /v1/me` | Never                              |
| `standard`    | Every remaining route: Speaking questions, practice-content reads, chart and audio uploads, avatar, and the async Speaking job routes                  | Never                              |
| `best-effort` | Every operation that dispatches to an AI Service during the request: Writing and Speaking grading, and v2 practice creation and grading                | When the AI Services are saturated |

`critical` covers the calls you need in order to keep operating, so a
saturation never stops you from authenticating, rotating a key, or reading your
own profile. `best-effort` is where a refusal costs you least: a shed request
is refused before it reaches an AI Service, so it is not billed and you can
send it again later.

Tier is a gateway decision only. AIHUB does not forward it to the AI Services;
the documented AI Service contract is unchanged (ADR-0173). Recovery is
hysteretic: AIHUB restores a shed tier only after saturation stays below its
threshold for a sustained window, so a single quiet second does not cause the
next one to flood.

---

## 9. Integration checklist

### Customer onboarding

- [ ] AIHUB account registered and Organization created through `POST /v1/organizations`
- [ ] Capabilities confirmed for the Organization; any change on an existing Organization requested from an operator
- [ ] Staging and production base URLs recorded separately
- [ ] API key stored server-side in a secret manager, never in a client build
- [ ] Staging and production keys stored separately and used only with their allowed environment
- [ ] Decided between Declared User IDs and Signed User Assertions
- [ ] `X-User-Identity` matches the Organization's saved mode on requests that send it
- [ ] Signed only: signing private key never leaves your infrastructure
- [ ] Signed only: active Organization owner configured the exact issuer and one public JWKS source on HTTPS port 443
- [ ] Signed only: current `kid` and signing algorithm match exactly one usable JWKS key
- [ ] Production servers can [open a connection](#when-you-cannot-connect-at-all) to `https://api.aihubproduction.com`, tested from the address they will use
- [ ] At least one successful staging request verified before production access

### Every request

- [ ] Declared: use a stable, opaque ID for a known learner, or reuse the ID AIHUB assigned for later steps of that flow
- [ ] Signed: assertions minted per request, ≤ 300s lifetime, with a fresh `jti`
- [ ] When supplying a learner identity to grading, send it in `X-User-Identity`
- [ ] `Idempotency-Key` generated per Writing submission and reused across retries
- [ ] Speaking: catalog fetched from `GET /v2/ielts/speaking/questions`; the submitted `question_id` and `prompt_text` come from the same entry
- [ ] Speaking audio is one supported file within the documented size limit
- [ ] Client timeout is ≥ 90s for Writing and Speaking v1; ≥ 330s for Speaking v2 question grading
- [ ] Client timeout is ≥ 150s for Speaking v2 Part/Test grading; ≥ 90s for Speaking JSON-by-URL
- [ ] Branch on known `error.code` values; for an unknown code, use HTTP status
      and `error.retryable`, never the message
- [ ] Retries limited to `retryable: true`, with jittered backoff; do not blindly retry Speaking
- [ ] `request_id` logged for every call, and `X-Correlation-Id` sent
- [ ] Bounded parallelism for grading

### Key rotation and changes

- [ ] New public key published before any assertion uses its `kid`
- [ ] Old and new keys overlap until AIHUB has adopted the new key and all old assertions have expired
- [ ] JWKS stays within the 16-key maximum throughout the rotation
- [ ] Issuer, JWKS source, and allowed-algorithm changes saved in the Organization config before the signer changes
- [ ] Updated inline JWKS saved before signing with a new `kid`

---

## 10. Getting help

Include the `request_id` from `meta` or from the error body. It identifies the
exact request in AIHUB's logs, including its timings and which AI service was
involved. Without it, a report is hard to trace.

Essay text, API keys, and assertions never appear in AIHUB logs, so a
`request_id` is the only handle we have.

AIHUB support is staffed Monday to Friday, 09:00 to 18:00 Vietnam time (UTC+7),
excluding Vietnamese public holidays. Outside those hours, response is best
effort. During an incident that affects your Organization, AIHUB emails your
Organization owner contact when the incident is confirmed, as it progresses,
and when it is resolved. AIHUB has no public status page.

## Public API versioning and migration

Compatible control-plane and upload routes are served under both `/v1` and
`/v2`. For these routes, change the leading path segment while preserving the
method, credentials, request and response, and error behavior. The Speaking and
Writing grading contracts have their own migration instructions above.

`/v1/ielts/speaking/grading-json` has no direct successor and retires with `/v1`.
Move that flow to audio upload and asynchronous v2 grading jobs, whose request
and response contracts differ. `/v1` remains available during migration and
rollback. Its current sunset is 2027-11-02T00:00:00Z. The backend publishes the
route compatibility inventory in `openapi/route-compatibility.json`. Customer
Web migration evidence is owned by its repository and is required before the
Public API owner approves retirement. An approved extension publishes a later
sunset and restarts the retirement review.

## Deprecation headers

A route or major slated to retire publishes `Deprecation` and `Sunset`.
A `Link: rel="successor-version"` header appears when that route has a concrete
replacement, and points to its operation anchor such as
`/docs?version=v2#auth.login`. A route without a successor still publishes the
dates. `Deprecation` is the RFC 9745 structured date (`@` followed by Unix
seconds) when the route was deprecated. `Sunset` is the HTTP-date of its
published retirement deadline.

Superseded supported OpenAPI documents publish `x-api-major-lifecycle` with
`deprecationAt`, `sunsetAt`, `successorMajor`, and `successorDocs`. Route-level
`x-deprecated-sunset` remains available. The earlier sunset chooses the
migration link when route and major metadata coexist; deprecation uses the
earlier deprecation date independently. AIHUB keeps a superseded major
available for at least 12 months after its successor's release. If a supported
flow still needs the old major at the 90-day or 30-day review, the owner
publishes an approved extension and restarts the review.

A retired known route returns `410 Gone` with `API_VERSION_RETIRED` and
`details` containing `retired_major`, `route_id`, and either a `successor`
object (`id`, `method`, `path`, `docs`) or `successor: null` with `client_impact`.
The `Link` header appears only when the successor exists. Unknown paths and
methods under the retired major return its `retired_major`, `successor_major`,
and `successor_docs` with a major documentation link. `/docs` and
`/openapi/vN.json` serve supported majors.

## Grading behavior changes

The model, prompt, and rubric behind an operation can change while the response
shape stays the same, and a band can move for the same input. If you keep your
own validation set, you cannot see this from a response: AIHUB does not expose
model identity or a grading version.

AIHUB records each such change in the [grading changes log](grading-changes.md).
It tells you at least 14 days ahead when a planned change is expected to move
bands noticeably, and no later than the day a smaller or urgent change takes
effect. For a change announced ahead of time, AIHUB also emails your
Organization owner contact. When AIHUB detects a shift it was not told about,
it announces the shift once confirmed, with the evidence.

AIHUB does not promise that scores stay the same, re-grade results already
returned, roll back for a single customer, or compensate for a shift, and you
cannot pin a grading behavior. Re-check your validation set against each entry,
and contact support with a `request_id` if it breaks (see "Getting help").
