# ADR-0213: Confirm User Account erasure before releasing the email

- Status: Accepted. Implemented by #651. [ADR-0216](0216-redact-ownership-transfer-audit-detail.md) amends audit redaction. The confirmation producer is tracked in #654.
- Date: 2026-12-01
- Related issues: [#651](https://github.com/AiHub-Ecosystem/aihub-be/issues/651), [#653](https://github.com/AiHub-Ecosystem/aihub-be/issues/653), [#654](https://github.com/AiHub-Ecosystem/aihub-be/issues/654)
- Amends: [ADR-0209](0209-user-account-closure.md), decisions 3, 5, 6, 9, and 11

## Context

Account closure ends access in one transaction. Account erasure can fail after
that transaction commits. The existing canonical email and username let a retry
find remaining data, including historical invitation audit labels and queued
mail. The email dispatcher can also hold a lease across closure, and an
Organization can invite the same address while the closed account still holds it.

## Decision

1. `user:close` invokes the shared erasure use case after the closure transaction
   commits and reports the stable account ID. `user:erase` takes that ID and
   resumes work on a closed account. An incomplete erasure leaves closure in
   effect. Both paths report `erased`, `already absent`, `in progress`, or
   `failed` per store. The CLI returns a nonzero exit status for `in progress`
   or `failed`.
2. Keep the canonical email and original username until the work that depends on
   them is confirmed. Clear identifying audit labels under #653 before deleting
   the invitation rows needed to find those labels. Clear membership target
   labels by the stable account ID. The audit outcome reports label redaction.
   Historical ownership-transfer detail is covered by #653 and remains
   addressable by the audit actor ID. Erasure covers incoming
   invitations in every state. The final cleanup and release of the canonical
   email serialize with creation of invitations for that address. An invitation
   committed before release is in scope. An invitation created after release is
   fresh activity. This uses the existing identity as the retry anchor.
3. For queued mail, use authoritative metadata where available and validate the
   decrypted payload by kind where needed. Some kinds identify the recipient by
   account ID. If a candidate cannot be excluded and its payload cannot be read
   with the recorded key version, report `failed`. Cancel matching incoming
   mail and clear its payload. For queued invitations the person sent to someone
   else, replace the embedded sender username with the same `closed~` placeholder
   the account uses. Keep the invitation and its credential intact. Any rewrite
   and account rename must agree across retries. The process creates no plaintext
   recipient index and logs neither addresses nor payloads.
4. A queued request that has been cancelled cannot be claimed for dispatch. An
   affected request holding a live dispatch lease is `in progress`. It may still
   reach the provider or finish after closure. A retry confirms the final state
   or handles the remaining payload once the lease ends. This guarantee is tied
   to outbox cancellation because the closure transaction and provider handoff
   cannot commit atomically. The distinct closure confirmation in #654 may
   remain queued while the rest of erasure completes. Provider acceptance or
   terminal failure clears the payload.

## Customer Web response for self-closure

Accepted on 2026-12-02. Implementation is tracked in
[#654](https://github.com/AiHub-Ecosystem/aihub-be/issues/654).

After the closure transaction commits and every session is revoked, the route
attempts the shared Account erasure operation, including Avatar erasure under
[ADR-0214](0214-erase-closed-account-avatars-at-origin.md). It returns `204`
when those steps confirm completion and `202` when closure has committed and
erasure is incomplete. A queued closure confirmation may outlive either
response.

Customer Web signs the person out on either response. With `202`, it confirms
that the User Account is closed and says that erasure is incomplete. The
closure is permanent even when a store is temporarily unavailable, so the
person receives a successful closure response and Operations owns recovery.
Report the stable account ID and available per-store outcomes to Operations
for `user:erase`. If the process stops before reporting, the committed
`user_account.closed` audit event identifies the account for an idempotent retry.

## Retry from the closure tier

Accepted on 2026-12-04 for [#2214](https://github.com/AiHub-Ecosystem/aihub-be/issues/2214).
Implementation and release evidence are recorded with that issue.

`user:erase` uses the runtime `DATABASE_URL` and runs from the service whose
tier committed the closure. Its outbox keyring and Avatar storage configuration
come from that same service. Sandbox self-closure and its recovery use Sandbox
account rows. This corrects the Production-only assumption recorded in
[ADR-0209](0209-user-account-closure.md). `user:close` continues to select the
Production control-plane database.

Both preview and execution require `--reviewed true`. Production and Sandbox
also require an explicit matching `--target`. Before erasure starts, inspect
the connected database and require its deployment, an explicit runtime scope,
and the scope-owned Avatar bucket to agree. Unknown databases are refused.
The named local database lanes may omit `--target`, while retaining scope and
bucket validation.

Preview reports the account ID, connected database, runtime scope, bucket and
proposed action. It makes no S3 request and decrypts no outbox payloads. Actual
erasure first loads a valid outbox keyring and configured storage credentials.
An unreadable retained key version remains a per-store failure, with the
identity needed for retry retained under the existing transaction guarantee.
Storage availability is established by the existing Avatar erasure pass.

The tests in `src/cli/commands/user-account-erasure-cli.spec.ts` cover preflight
and target confirmation. The database-lane scenario in
`test/db/auth/accounts/user-account-erasure-cli.spec.ts` commits self-closure, retries
through the normal CLI with an unavailable outbox key version, restores the
key version, and checks idempotent completion in each scope. It uses isolated
databases and an S3 boundary fixture. Production and Sandbox service smoke
evidence is still required at release.
