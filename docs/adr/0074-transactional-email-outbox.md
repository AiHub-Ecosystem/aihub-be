# ADR-0074: Transactional outbox for account and invitation email

- Status: Accepted; transaction-handle boundary amended by [ADR-0083](0083-email-delivery-transaction-handle-lifetime.md); authentication rate limits amended by [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md); dispatch ordering and credential-expiry cancellation alerts amended by [ADR-0117](0117-prioritize-and-pace-email-outbox-dispatch.md); daily reservation accounting amended by [ADR-0119](0119-shared-durable-email-daily-budget.md); actionability and stale cancellation for a request without a credential amended by [ADR-0120](0120-notification-event-catalog.md); provider-wide failure attempts and retry behavior amended by [ADR-0122](0122-provider-wide-email-outage-backoff.md); payload envelope binding amended by [issue #439](https://github.com/AiHub-Ecosystem/aihub-be/issues/439); unavailable key-version handling and retention amended by [issue #266](https://github.com/AiHub-Ecosystem/aihub-be/issues/266); accepted addresses amended by [ADR-0124](0124-one-email-address-has-one-canonical-form.md); request-boundary backpressure amended by [issue #635](https://github.com/AiHub-Ecosystem/aihub-be/issues/635); provider response classification amended by [issue #449](https://github.com/AiHub-Ecosystem/aihub-be/issues/449); credential expiry rechecked at provider handoff amended by [issue #1034](https://github.com/AiHub-Ecosystem/aihub-be/issues/1034); Organization Invitation email copy and payload amended by [ADR-0121](0121-organization-name-in-invitation-email.md); WAL-triggered dispatch amended by [ADR-0153](0153-wal-triggered-email-delivery.md); Redis-as-queue rule given one scoped exception, the Speaking grading job execution queue, by [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md); cancel reasons, suspended-Organization invitations, request traceability, and idempotency-conflict classification amended by [issue #441](https://github.com/AiHub-Ecosystem/aihub-be/issues/441)
- Date: 2026-10-05
- Amended by: [ADR-0241](0241-bounded-email-dispatch-lease-protection.md) (dispatch lease validity and bounded recovery; implemented locally, release pending); [issue #2405](https://github.com/AiHub-Ecosystem/aihub-be/issues/2405) (payload-changed conflict classification and the first-attempt handoff crash window).
- Related issue: [#230](https://github.com/AiHub-Ecosystem/aihub-be/issues/230)
- Amends: [ADR-0025](0025-password-recovery-boundary.md) (email delivery only), [ADR-0038](0038-bearer-management-idempotency-scope.md) (invitation email delivery only)

## Context

Registration, verification resend, password recovery, and organization invitation send commit durable account or token state before calling Resend with a five-second timeout. Waiting for that provider couples committed work to a network call, while enqueueing only after commit can lose the email if the process stops between the two operations. Email delivery therefore needs a durable handoff committed with the state it serves.

## Decision

Each affected operation writes its Email Delivery Request in the same PostgreSQL transaction as its account, token, or invitation mutation; invitation audit evidence stays in that transaction as well. A failed transaction commits neither the mutation nor the request. The HTTP request returns after this commit and never waits for Resend. Redis is not used as a queue because it is ephemeral protection/cache state, not durable control-plane storage.

Registration and invitation creation keep their `201` success status and add `emailDeliveryStatus: "queued"`. That value is the acceptance-time result: it confirms AIHUB accepted the request for dispatch, not that a provider accepted it or that it reached an inbox. Authentication registration can return `suppressed` when the recipient ceiling in ADR-0096 is full; it still commits the pending account without an outbox item. Verification resend remains a generic bodyless `202`. Password recovery remains a generic `202` for known, unknown, pending, and disabled accounts; its copy says that AIHUB accepted a request to send instructions only if the account is eligible and does not confirm email delivery. These two generic routes do not expose whether an outbox item exists. Provider delivery failure is no longer a synchronous `503`; a failure to commit durable state and its outbox request remains a safe `5xx`.

## Dispatch evidence and suspended Organizations (#441)

A `cancelled` request carries one of two `cancel_reason` values:
`credential_expired` or `not_actionable`. Superseded, consumed, and revoked
credentials all read as `not_actionable`, because none of the credential tables
records which close it was. The schema still admits `credential_superseded` and
`credential_revoked`; no current writer produces them. An Organization
Invitation whose Organization is not active is closed at send time, so a
suspension stops invitation email already in the queue.

A credential-bearing request records the non-secret id of the token row or
invitation it serves in `credential_id`, which outlives the erased payload. The
invitation audit event records the request id it queued.

A recognized `409 concurrent_idempotent_requests` refunds the reserved delivery
attempt and defers the queued request under [#1390](https://github.com/AiHub-Ecosystem/aihub-be/issues/1390).
The owner-guarded database release restores the previous consumed-attempt count
and timestamp, clears the lease owner, and persists a retry deadline at least 60
seconds after the provider response is received. A longer valid `Retry-After`
delta-seconds value or HTTP date extends the wait. Missing, malformed, zero,
short, and past values use the 60-second minimum. Every repeated concurrent
response follows this policy, including a reservation after two consumed
attempts. Existing claim eligibility and capacity limits can delay handoff
further. Each provider request retains its rate-cap and daily-budget charges.

The refund guarantee begins when the database release commits. A new poller
reads the restored budget and retry deadline. Same-process recovery reconciles
uncertain acknowledgement, retries a still-owned refund, and respects terminal
state or another owner. Pending refund intent is process-local. Process death
or ownership takeover before commit may leave the reservation consumed. An
unrefunded third reservation can end as terminal `outcome_unknown` after lease
expiry. This boundary is accepted in #1390.

A changed payload under the key ends the request as `failed` with
`payload_changed_suppressed`, because Resend stores a successful keyed
request: a different payload under the same key proves an earlier handoff was
stored by the provider. Sending the re-rendered payload under a fresh key
would deliver a second copy, so the re-rendered content stays suppressed and
the stable key is retained (ADR-0122); the distinct terminal code separates
that known suppression — earlier content delivered, new content not sent —
from `outcome_unknown`, where no handoff outcome was ever recorded. Every
send carries the stable key and the provider's documented `409` responses
are idempotency conflicts, so a `409` whose body is truncated, unparseable,
or carries an unknown name proves neither and ends bounded as
`outcome_unknown` with reason `unknown`, instead of burning attempts as
`provider_rejected`; it does not assert a payload change (#2405). The request ID remains the provider
idempotency key. ADR-0122 accepts duplicate suppression
within the provider's 24-hour retention and possible duplication after that
boundary for longer-lived notices, including the 14-day near-expiry window.
Credential actionability, expiry, per-kind stale settlement, queued-age signals,
and first-handoff evidence continue to apply through repeated deferral.

The first-attempt crash window is an accepted bounded tradeoff (#2405). The
attempt is spent before the provider call so the three-attempt cap is hard,
and a process that dies — or a staging write that fails — after the provider
response arrives but before the first-handoff record commits leaves no
durable evidence of that handoff; the attempt stays spent, unlike a
transport error classified in-process. A live process still gets a second
durable write in the acceptance transition, and a later accepted retry
stages its provider ID while preserving the first-handoff timestamp
(#2339), so recovery can settle without sending again. Only repeated
deaths in that narrow window can exhaust a delivered email into
`outcome_unknown`. Refunding unrecorded attempts on recovery was rejected:
it would break the hard cap and could send past three provider calls.
This matches the bounded recovery accepted in ADR-0241.

## Payload binding (#439)

The sealed payload is authenticated against the request it belongs to: envelope
version `v2` carries the request id and kind as associated data, so a ciphertext
copied onto another row or kind does not open. `v1` envelopes, which carry no
associated data, are still read until the rows sealed under them leave the queue.
A payload that cannot be opened, or that no handler accepts, ends the request as
`failed` with `payload_unreadable` and raises the terminal-failure signal, where
it used to be cancelled as `not_actionable` without one. A key version the
instance no longer holds ends with `key_unavailable`, erases its payload, and
raises the same terminal-failure signal. The scheduler reports queued key
versions absent from its keyring before its first poll. A `v1` reader cannot
open `v2`, so the reader ships first (runbook, "Release order for the bound
payload envelope").

## Backpressure at the request boundary (#635)

The four routes that queue a credential email (registration, verification
resend, password recovery, and organization invitation) refuse a request with
retryable `503 EMAIL_DELIVERY_BACKLOGGED` and `Retry-After` when the oldest
queued request of their kind has waited 75% of the credential's lifetime,
instead of acknowledging mail the outbox would later cancel as
`credential_expired`. The check reads the queue age the backlog gauge already
reads, runs before the rate limits are spent and before the transaction, and
writes nothing. A queue age that cannot be read admits the request: a missing
signal must not refuse every sign-up. The refusal depends on the queue and never
on the address, so the generic routes still do not reveal whether an account
exists.

## Delivery lifecycle and retry

An Email Delivery Request is `queued` after durable acceptance, `provider_accepted` after the email provider accepts the API request, `failed` after bounded attempts stop without provider acceptance, or `cancelled` when its credential is superseded, expired, revoked, or otherwise no longer actionable before provider handoff. `provider_accepted` does not mean inbox delivery. The worker checks that the credential is still actionable before dispatch, and checks its expiry again against fresh time after the rate, budget, and attempt reservations, immediately before the provider call; a credential that expired during those waits is cancelled as `credential_expired` and the provider is not called. This guarantee holds at the start of provider handoff: it does not promise delivery before expiry, or exclusion of a revocation that lands after that final check. Cancellations for superseded, revoked, and other non-expiry reasons are expected lifecycle handling and do not page; [ADR-0117](0117-prioritize-and-pace-email-outbox-dispatch.md) adds an alert for queued credentials cancelled as `credential_expired`.

Each attempt has an explicit five-second timeout. A request receives at most
three consumed delivery attempts, with bounded retries after one minute and five
minutes. The classified refunds described here and in ADR-0122 preserve that
budget. No attempt runs after the token expires. Every retry uses the outbox
request's stable Resend `Idempotency-Key`. Resend documents 24-hour key retention,
which bounds duplicate suppression for prolonged deferral.

The Resend adapter passes the HTTP status, `Retry-After`, bounded idempotency
conflict classification, and parsed provider message metadata to the poller.
Its bounded body parser discards raw provider response content. Responses `400` and `422`
fail the request immediately with `provider_permanent_rejection`, and the
existing durable terminal-failure notification reports that failure once.
Responses `401` and `403` do not consume an attempt: the poller restores the
previous attempt count and timestamp, defers the request for five minutes, and
pauses the rest of its claimed batch and subsequent passes for that interval.
It emits one bounded credential-configuration alert per poller until a send is
accepted. Response `429` also does not consume an attempt and is deferred for
the provider's `Retry-After` delta-seconds or HTTP date, with a 60-second default
when the header is absent or invalid. Other non-success statuses, including
unclassified `4xx` other than `409`, use the existing bounded retry policy and
`provider_rejected` code.

Each existing application instance runs the poller against its own environment database (Production or Sandbox). PostgreSQL claims use `FOR UPDATE SKIP LOCKED` plus a lease to coordinate concurrent instances; the stable provider idempotency key covers retries after an uncertain handoff. No separate worker container is added. On provider acceptance, retry exhaustion, or cancellation, the encrypted message payload is erased while delivery state and attempt evidence remain available for operations. Terminal `failed` items produce a safe structured event and metric and trigger an alert; logs contain no email address, token, message body, or raw provider response. Cancellations remain routine except when a queued credential expires before dispatch; [ADR-0117](0117-prioritize-and-pace-email-outbox-dispatch.md) adds a bounded alert signal for `credential_expired`.

## Security and preserved boundaries

The outbox retains the email payload only as authenticated ciphertext under a versioned AEAD key supplied through Vault. The key version accompanies the ciphertext, and old key versions remain available while queued items need them. Plaintext message content and tokens are never persisted or logged. Token tables continue to store hashes; the encrypted outbox payload is erased when the request reaches a terminal state.

Existing per-route IP limits and token lifetimes do not change: verification and organization invitation tokens remain valid for 24 hours, and password reset tokens for one hour. Authentication email budgets follow ADR-0096. A delivery failure does not refund a rate-limit attempt. Invitation idempotency replay returns the original `201` result without creating another outbox item or spending another allowance.

## Consequences

Registration may create a pending account whose verification email later fails; the user can use the existing resend flow, which stays generic. Invitation records likewise remain durable if dispatch ultimately fails. Operators can distinguish queued, provider-accepted, cancelled, and failed requests, while callers are never told that an email reached an inbox. The token-bearing ciphertext and Vault key lifecycle add security and rotation work, accepted to preserve a stable token across process restarts and bounded retries.
