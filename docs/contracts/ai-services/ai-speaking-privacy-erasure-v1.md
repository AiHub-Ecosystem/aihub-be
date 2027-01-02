# AI Speaking privacy erasure provider contract v1

Status: The AI Speaking team reports this route deployed in Production with its
credential configured as of 2027-01-02, for Production commit
`c9618dab67762eb94cab063ea9d493c394fbb0f0`. AIHUB has not called the route yet,
and no AIHUB capture or fixture exists yet. The provider also has automated
tests only, with no captured Production run, so the first live test should use
one synthetic learner. AIHUB keeps its `speaking_provider` step off until the
token is delivered, the owner approves, and the key-recovery condition in
[vault-recovery.md](../../operations/vault-recovery.md#current-state) is
settled.

Owner: AI Speaking service. Consumer: AIHUB Operator end-user erasure workflow
([#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781),
[ADR-0231](../../adr/0231-durable-cross-store-erasure-recovery.md)).

Source: the provider's written answers on 2027-01-02 in
[#2781](https://github.com/AiHub-Ecosystem/aihub-be/issues/2781).

## 1. Endpoint and authentication

- Method and path: `DELETE {base}/v1/privacy/user-data`
- Production host: `https://api-ielts-speaking.aihubproduction.com`
- Required headers:
  - `Authorization: Bearer <erasure token>` — a separate static token issued
    by AI Speaking through a private channel, not the `x-client-id` /
    `x-secret-key` grading credential. Only one token is valid at a time with no
    overlap period, so rotation must be agreed by both teams.
  - `X-AIHUB-Organization-Id` — exact Organization value to erase.
  - `X-AIHUB-User-Id` — exact End-User ID to erase.

The route deletes only the exact `(Organization ID, End-User ID)` pair it
receives. Because AIHUB Sandbox sends the UUIDv5 returned by
`speakingSandboxOrganizationId` ([ADR-0140](../../adr/0140-tenant-identity-is-the-organization-and-end-user-id-pair.md)
decision 2), AIHUB calls the route twice: first with the original `org_...`
value, then with the Sandbox UUIDv5. The step completes only when both calls
succeed.

## 2. Responses and retry semantics

- `204`: database rows are deleted and storage has accepted deletion of the
  audio files; nothing is queued for later. Repeating the call is safe and also
  returns `204`, including when no data existed, so `204` does not prove that
  data existed.
- `503` with `Retry-After: 5`: failure, possibly after deleting part of the
  data. Sending the same request again continues the erasure. AIHUB treats this
  as retryable (`speaking_provider_unavailable`).
- `503` without `Retry-After`: the provider has no erasure token configured.
  AIHUB treats this as non-retryable `action_required` / `provider_disabled`
  without reading the response body.
- `400`: missing or malformed identity header. AIHUB treats this as
  non-retryable `action_required` / `unexpected_status`.
- `401`: wrong token. AIHUB treats this as non-retryable `action_required` /
  `unauthorized`.
- `422`: listed by the provider's OpenAPI document, not expected for this route.
- Client timeout or network failure: the route first waits for writes in
  progress for that learner; if the client times out, send the request again.
  AIHUB uses a 15 s timeout per call so both calls fit within the 60 s step
  lease, and retries with `speaking_provider_unavailable`.

## 3. Permanent erasure

Erasure is permanent for the exact `(Organization ID, End-User ID)` pair. Later
results for that pair are not stored. Question grading can still return `200`,
while reading that result back returns `404`. Customers must not reuse an
erased End-User ID. See the 2027-01-02 amendment to
[ADR-0231](../../adr/0231-durable-cross-store-erasure-recovery.md#amendment-2027-01-02-2781-ai-speaking-erasure).

## 4. What is deleted

For the exact `(Organization ID, End-User ID)` pair:

- Question, Part and Test results, including transcripts, pronunciation errors
  and teacher ratings
- The learner's audio files referenced by those results
- Micro-exercises and generated sentence audio
- The learner's cached state in Redis
- API request logs for the learner, and the provider-call logs linked to those
  requests or exercises

## 5. What stays

- A keyed hash of the pair, with its Organization ID, kept permanently to block
  later writes
- Shared single-word audio and question prompts, which are not linked to a
  learner
- Provider-call logs that cannot be linked to the learner, for up to 30 days
  (payload capture is off in Production)
- v1 records stored under the older shared default Organization value from
  before 2026-10-31. AIHUB does not erase these automatically because a call
  with the shared value could delete another Organization's learner who has the
  same End-User ID.
- In rare cases, an audio file whose upload was interrupted at the moment of
  erasure, or an old v1 file with no database record

## 6. Not verified yet

The following remain open and must not be recorded as deleted:

- Retention of database backups
- Older object versions in storage
- Application logs outside the database
- Copies held by the provider's speech and model providers
