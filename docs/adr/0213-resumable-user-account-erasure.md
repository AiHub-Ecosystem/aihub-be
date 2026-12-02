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
   remain queued while the rest of erasure completes. Its terminal delivery or
   failure clears the payload.
