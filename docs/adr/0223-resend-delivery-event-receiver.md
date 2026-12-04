# ADR-0223: Receive and deduplicate Resend delivery events

- Status: Accepted
- Date: 2026-12-04
- Approval: User approval of the recommended options in the #2239 grill.
- Related issues: [#2239](https://github.com/AiHub-Ecosystem/aihub-be/issues/2239), [#384](https://github.com/AiHub-Ecosystem/aihub-be/issues/384), [#2237](https://github.com/AiHub-Ecosystem/aihub-be/issues/2237), [#2238](https://github.com/AiHub-Ecosystem/aihub-be/issues/2238)
- Related: [ADR-0074](0074-transactional-email-outbox.md), [ADR-0124](0124-one-email-address-has-one-canonical-form.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md), [ADR-0219](0219-undeliverable-recipient-list.md)

## Context

AIHUB needs provider evidence after an Email Delivery Request reaches
`provider_accepted`. Resend sends signed delivery notifications, but accepting
one more time or applying the same notification twice must not change the
Undeliverable Recipient List twice. The receiver must also handle a delivery
that arrives before the outbox row has committed its Provider Message ID.

The route receives provider traffic, so its signature boundary must use the
exact raw bytes. The event store contains enough metadata for deduplication,
retention and later correlation without becoming a copy of the provider
payload.

## Decision

1. **Route and body boundary.** Serve `POST /internal/webhooks/resend` outside
   `/v1`, the operation catalog, OpenAPI and customer authentication. Use a
   route-scoped Fastify `preParsing` hook to retain the exact raw bytes. The
   existing global 1 MiB body limit still applies.
2. **Signature verification.** Require `svix-id`, `svix-timestamp` and
   `svix-signature`. Verify HMAC-SHA256 over
   `${svix-id}.${svix-timestamp}.${rawBody}` with the `whsec_` secret, compare
   with `timingSafeEqual`, accept one matching `v1` signature from a
   multi-signature header, and allow an absolute timestamp difference of at
   most five minutes. Missing, invalid, stale and future-out-of-window
   signatures return `401` before any write.
3. **Payload handling.** Capture real signed Sandbox fixtures for
   `email.bounced`, `email.complained` and `email.delivered` before implementing
   the mapper. A known event requires one recipient and a valid provider event
   timestamp. AIHUB normalizes the verified address with `normalizeEmail`.
   Missing, multiple or invalid recipients return `400` without a write.
   Validly signed unknown event types with a valid JSON envelope are stored and
   acknowledged without changing the list.
4. **Classification.** A permanent `email.bounced` event creates or updates
   an active listing with reason `hard_bounce`. An `email.complained` event uses
   reason `complaint`. Transient, unknown or undetermined bounces,
   `email.delivery_delayed`, `email.failed` and `email.delivered` never remove
   or clear a listing.
5. **Event identity and transaction.** Deduplicate on the provider's
   Webhook Delivery ID (`svix-id`). The first valid delivery commits its event
   row and any listing effect in one PostgreSQL transaction. A duplicate returns
   `2xx` and has no effect, including when the duplicate body differs. The
   event row is not committed when applying its effect fails, so Resend retries
   the delivery. A committed transaction is acknowledged with `2xx`.
6. **Event store.** Create `resend_webhook_events` with `svix_id` as the
   primary key and `email_id`, `event_type`, `bounce_type`, `occurred_at` and
   `received_at` as the retained fields. `svix_id`, `event_type` and
   `received_at` are required. The other provider metadata is nullable for
   future event types. Add indexes for provider message correlation and
   retention. Do not store address, raw payload, Organization, Environment,
   request ID or signature.
7. **List lifecycle.** A new event after operator removal creates a new active
   row under the current Email Outbox key version. A closed row remains an
   audit record and is never reopened. For one address, `first_event_at` is the
   minimum event time, `last_event_at` the maximum, and `event_count` increases
   once per new Webhook Delivery ID. The earliest event keeps the row reason;
   equal timestamps use the transaction that commits first.
8. **Correlation and retention.** Join events to
   `email_delivery_requests.provider_message_id` at read time. An event may
   join a request committed after the event. It is never attributed to another
   request. Purge events 30 days after `received_at` when joined and 7 days
   after `received_at` when unmatched.
9. **Failure and observability behavior.** A missing webhook secret returns
   `503`, writes nothing and does not stop application boot. Post-signature
   database, keyring or address-encryption failures return `503` without a
   commit. Logs contain only outcome, event type, failure class and HTTP
   status. Metrics use bounded labels and contain no delivery ID, email ID,
   address, raw payload, signature or provider response.
10. **Secret rollout.** Release N teaches the runtime loader to accept the
    optional `resend.webhook_secret` bundle key and `RESEND_WEBHOOK_SECRET`
    env-mode value. Release N+1 renders the Vault key after the reader is
    deployed, following ADR-0128. Before N+1, operators configure Production
    and Sandbox Resend webhooks for `email.bounced`, `email.complained` and
    `email.delivered` and capture the signed fixtures.
11. **Maintenance placement.** Run event purge through the existing
    `EmailOutboxPollerScheduler` cleanup lifecycle, with its single-flight and
    shutdown-drain behavior. Do not add a separate process timer or cron.

## Considered options

- **Verify a parsed JSON object.** Rejected because re-serialization can change
  the signed bytes.
- **Store the raw payload for later debugging.** Rejected because the event
  store does not need message content or recipient data and the issue requires
  bounded personal-data retention.
- **Deduplicate by Provider Message ID.** Rejected because one accepted email
  can produce multiple distinct provider deliveries and the provider delivery
  ID is the identity of one webhook delivery.
- **Acknowledge unknown signed events with no stored row.** Rejected because a
  bounded metadata row preserves deduplication and future correlation without
  applying an unknown effect.
- **Reopen a removed listing.** Rejected because operator removal is an audit
  decision and must remain visible as a closed row.
- **Create a separate purge worker.** Rejected because the existing scheduler
  already owns background lifecycle and shutdown coordination.

## Consequences

The route can safely acknowledge Resend retries without duplicating list
effects. Events arriving before the outbox Provider Message ID remain useful
for later correlation. Unknown signed event types are retained as bounded
metadata and do not silently become policy changes.

The event table contains provider metadata that may be linkable to an email
recipient through Resend and the outbox. The privacy inventory must record its
classification, purpose, recipients and retention. The receiver has no public
API contract and does not expose delivery state to customers.

## Verification and rollout

Implementation must add real signed fixtures, raw-byte signature tests,
timestamp-boundary tests, duplicate and concurrent DB-lane tests, classification
tests, out-of-order correlation tests, purge tests, no-secret boot tests and
log assertions. The route must pass `bun run check:changed`, then
`bun run verify` before handoff. Runtime configuration examples, the CI boot
fixture, the privacy inventory, data dictionary and email outbox runbook are
updated in the implementation change.
