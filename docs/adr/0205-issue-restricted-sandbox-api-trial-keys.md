# ADR-0205: Issue restricted Sandbox API trial keys from the public demo

- Status: Accepted
- Date: 2026-11-29
- Related issue: [#2082](https://github.com/AiHub-Ecosystem/aihub-be/issues/2082)
- Amends: [ADR-0094](0094-sandbox-demo-key-admission.md) to allow a visitor without a customer key to obtain limited Live grading through the trial
- Related: [ADR-0056](0056-customer-sandbox-test-tier.md), [ADR-0095](0095-demo-environments-and-sandbox-allowance-policy.md), [ADR-0044](0044-organization-suspension-boundary.md), [ADR-0203](0203-authentication-caller-budgets-group-ipv6-prefixes.md)
- Implementation: Writing Task 2 pilot in #2082. Expansion is pending.

## Context

Today a visitor supplies an eligible Organization API key for Live grading in the
Writing Workbench. The trial lets someone arriving from the landing page obtain a
credential and run the request from their terminal without account setup. A
shared public key would give every visitor the same credential and make targeted
revocation and per-visitor usage limits impractical. An authenticated Console
flow requires the account and Organization setup the trial is intended to remove.

## Decision

- The landing page leads to the existing Customer Web Writing Workbench. The
  visitor explicitly requests a trial key. The BFF calls a control-plane
  capability authorized only to issue trial keys. The control plane owns the
  credential write and a dedicated AIHUB-operated Organization owns the keys
  and usage. Sandbox reads key and Organization state through its existing
  restricted connection. The BFF and API derive the issuance credential from
  the provisioned BFF secret with a trial-specific HMAC purpose. The issuance
  route accepts only the derived credential in `X-AIHUB-Client-Secret`.
- Each grant has a separate key and an opaque, random Declared User ID. The
  backend verifies the ID bound to the key before idempotency lookup. The
  Workbench uses the same ID for grading and copies it into the cURL command.
  The key authorizes only `POST /v2/ielts/writing/task2/grade` on Sandbox.
  Backend admission checks the exact operation. The existing `writing.grade`
  scope also admits Task 1. Persist the internal trial scope so a grader that
  predates trial enforcement refuses the credential for Writing after rollback.
- A key expires 60 minutes after issuance. Enforce three issued keys per
  caller group per 24 hours and 100 total per UTC calendar month, including
  unused keys. Derive the group from the trusted caller address using the
  IPv4 address or IPv6 `/64` rule in ADR-0203. Concurrent issuance cannot
  exceed either limit.
- Admit at most two grading dispatches per key and 50 across the trial
  per UTC calendar month, including dispatches under a previous trial
  Organization, inside the existing 500-dispatch Sandbox
  ceiling. The operator explicitly approves the allowance for each month before
  trial issuance or dispatch. The trial fails closed when its policy or
  dispatch counters cannot be verified. Enforce the applicable dispatch limits
  atomically at the existing Sandbox reservation boundary. Count work sent to
  the AI service even if it times out. A completed successful replay consumes
  no further slot and requires a still-authorized key and bound identity.
- The Workbench exports a direct Sandbox cURL command with the trial key, the
  bound ID, and an `Idempotency-Key`. Retrying the same submission reuses the
  idempotency key. A new submission uses a new one. The Workbench explains when
  access is expired, exhausted, or paused and offers Mock or a visitor-supplied
  key. Direct calls receive the corresponding API error. Redact keys and avoid
  placing them in URLs, logs, or analytics.
- The pilot starts disabled and an operator enables it after verification.
  Suspending the trial Organization stops issuance and future grading admission.
  Each outbound trial attempt rechecks approval, Organization status, key
  status and expiry, and the bound identity using the restricted reader.
  If refused before dispatch, return the reserved slot.
  Already-dispatched work may finish. Unexpired, unrevoked keys can become
  usable after restoration. For permanent invalidation, revoke them or wait
  for expiry before restoring. The initial pilot uses the issued-key and
  dispatch limits without requiring CAPTCHA. Track issuance, dispatch usage,
  and refusals by reason. If abuse drains the budget early, pause the pilot
  and revisit human verification under [#1082](https://github.com/AiHub-Ecosystem/aihub-be/issues/1082)
  before expanding.

The trial's rolling caller and monthly issuance caps intentionally count across
Organizations. Preserve that narrow cross-Organization lookup when applying
the `api_keys` RLS rollout from [ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md).

## Verification before enablement

- A signed-out visitor requests a key through the Workbench, edits the essay,
  and runs the exported cURL command directly against Sandbox Writing Task 2
  `/v2`. The response follows the normal grading contract.
- Production, other operations, a mismatched identity, expired or revoked keys,
  and keys for a suspended trial Organization are refused before dispatch.
- Concurrent requests for the last issuance or dispatch slot admit at most
  one contender. Cover per-key, caller-group, trial-wide, and shared Sandbox
  limits, and the UTC month boundary without an approved allowance.
- A completed successful replay uses no additional slot. A timeout after
  dispatch consumes a slot. Verify the Workbench gives a clear response when
  trial issuance or grading is unavailable.

## Expansion after the first pilot

The accepted product target is one Sandbox trial API key and Declared User ID
for the approved Writing and Speaking operations. Roll out complete flows in
stages, starting with Writing Task 2. The next priority is a Speaking flow
from audio upload to grading and result retrieval. The expanded target covers
Writing Task 1 and Task 2, Writing exercise generation and grading, and
Speaking question, part, and test grading, including the uploads, result
reads, and grading jobs those workflows need. Publish the enabled operations
for each stage and enforce their authorization at the backend.

The decision and verification above govern the first pilot in #2082. The
expansion has the following stages and enablement requirements.

1. Open synchronous Speaking question grading after Writing Task 2. The
   existing multipart request carries the audio and the synchronous response
   carries the grade. Keep the two-dispatch limit per key at this stage.
2. At full Writing and Speaking coverage, raise the limit to 15 dispatches per
   key. The [captured three-Part Speaking workflow](../../test/fixtures/ai-speaking/README.md)
   uses nine dispatches. Writing adds five model operations, leaving one
   extra dispatch in the reference run. Keep the approved trial ceiling at
   50 dispatches per UTC calendar month within the Sandbox ceiling of 500.
3. Before enabling audio or chart upload intents for trial, enforce trial
   issuance and held-storage ceilings independently of AI dispatch admission.
   Check both before granting a presigned URL. The URL must expire by the
   trial key's expiry. Validate the storage ceilings against the reference
   workflow and available capacity before enablement.
4. Before an asynchronous Speaking job dispatches, the worker rechecks the
   trial key and trial availability. A queued job whose key has expired or
   whose trial access was withdrawn is refused before dispatch. Release its
   unused reservation. A job already sent to the AI service may finish and
   consumes its dispatch. Result polling requires a valid key and the
   Declared User ID bound to the job. This extends
   [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md) for trial jobs.

Verify each stage with a runnable end-to-end request before enablement.
Verify that exhausted upload budgets prevent URL issuance. Verify that an
expired or revoked key or a suspended trial Organization prevents queued work
from dispatching, and that sync and async requests cannot collectively exceed
the trial dispatch ceilings. Confirm the full reference workflow fits under
one key once all its operations are enabled.
