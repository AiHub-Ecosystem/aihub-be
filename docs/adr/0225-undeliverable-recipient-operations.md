# ADR-0225: Operate and alert on Undeliverable Recipients

- Status: Accepted; amended by [ADR-0234](0234-keep-recipient-protection-across-outbox-key-retirement.md) (#2307; implemented)
- Date: 2026-12-04
- Approval: User approval of all recommended options in the #2240 grill.
- Related issues: [#2240](https://github.com/AiHub-Ecosystem/aihub-be/issues/2240), [#384](https://github.com/AiHub-Ecosystem/aihub-be/issues/384), [#2239](https://github.com/AiHub-Ecosystem/aihub-be/issues/2239), [#2237](https://github.com/AiHub-Ecosystem/aihub-be/issues/2237)
- Amends: [ADR-0219](0219-undeliverable-recipient-list.md) (operator lifecycle and User Account erasure)
- Builds on: [ADR-0223](0223-resend-delivery-event-receiver.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md)

## Context

ADR-0223 receives and deduplicates signed Resend delivery events. ADR-0219
defines the deployment-wide Undeliverable Recipient List and the dispatcher
gate. Operators still need bounded alerts, a runbook, and a safe way to inspect
or remove a listing. Closed listings also need a finite retention policy.

## Decision

1. **Rate evidence.** Add a bounded `kind` counter for first provider
   acceptance and bounded classification counters for `hard_bounce`,
   `complaint`, and `unmatched`. Classification counters increase once when a
   new verified event row commits. The existing transport counter remains
   separate. No event, address, message ID, Organization, or Environment is a
   metric label.
2. **Rate windows.** Bounce and complaint rates use event `received_at` in a
   rolling 24-hour window. The denominator uses first `provider_accepted`
   handoffs in the same window. Numerators include unmatched verified events,
   count delivery IDs rather than addresses, and require at least 100 accepted
   handoffs before evaluation. Hard-bounce thresholds are warning `>2%` and
   critical `>4%`, with at least 3 events. Complaint thresholds are warning
   `>0.1%` and critical `>0.3%`, with at least 2 events.
3. **Silent webhook.** A tier alerts when at least 20 provider-accepted
   handoffs occur in six hours and no newly committed valid signed webhook event
   arrives in that window. Any committed signed event, including an unknown
   event type, proves transport activity. Prometheus `job` separates Production
   and Sandbox. Disabled Sandbox has no webhook or silence alert.
4. **Alert surfaces.** Use `AIHUBEmailHardBounceRateHigh`,
   `AIHUBEmailComplaintRateHigh`, and `AIHUBEmailResendWebhookSilent` in the
   `aihub-email-outbox` group. Rate alerts have warning and critical thresholds.
   Silence is warning. Alerts hold for five minutes, use
   `owner: aihub-operations` and `service: aihub`, and follow the existing
   warning and critical notification routes in the alert catalog. Missing
   Prometheus series evaluates as zero and does not fire.
5. **Operator commands.** Add `email:undeliverable:list` and
   `email:undeliverable:remove` to the `bun run cli` dispatcher. Both require
   an explicit `--target production|sandbox`. List defaults to active rows and
   supports `--status active|removed|all`, `--limit` defaulting to 100 and
   capped at 1000, and an opaque base64url cursor containing `created_at` and
   `id`. Results sort by `created_at DESC, id DESC`. Output is bounded text and
   includes the ID, decrypted address, reason, event times, count, creation
   time, and removal fields. There is no JSON output in this slice.
6. **Removal.** Remove requires `--id`, `--reason`, `--target`, and supports
   `--dry-run`. Reasons are at most 500 characters, contain no control
   characters or newlines, and are stored unchanged. The command uses the
   existing `runOperatorCommand` request ID and `self_declared_operator` actor
   source. A row lock makes concurrent removal deterministic. The first removal
   closes the row; later removal returns `already_removed` without changing
   audit fields. Dry-run reads and reports the effect without writing. Closed
   rows retain their ciphertext until normal retention purge.
7. **Key failures and redaction.** Listing fails with one bounded unavailable
   error when a retained key version cannot decrypt an address. It does not
   print the listing ID, ciphertext, HMAC, or key version. Removal by ID does
   not require address decryption. Plaintext addresses appear only in deliberate
   operator stdout. Logs, metrics, error envelopes, and command history exclude
   addresses and encrypted or pseudonymous values.
8. **Closed-row retention.** The existing hourly email cleanup lifecycle removes
   only closed rows with `removed_at` at least one year old, in batches of at
   most 5,000. Active rows are never removed. Cleanup participates in the
   scheduler's single-flight guard and shutdown drain. Completion and failure
   telemetry uses bounded event names and counts or failure classes only.
9. **Replay.** The runbook directs operators to Resend delivery attempts or
   provider-supported replay. Replay must reach the same signature verification,
   body validation, delivery-ID deduplication, and transaction path. No internal
   replay endpoint or CLI writes directly to the event or recipient-list tables.
10. **User Account erasure.** User Account erasure does not remove a matching
    Undeliverable Recipient. The list is deployment-wide sender-reputation
    protection and is not owned by a User Account. Only the operator removal
    lifecycle closes it.
11. **Verification.** Prometheus fixtures cover empty series, missing
    denominator, insufficient event count, below-threshold values, threshold
    crossings, and silence. CLI tests cover parsing, target safety, cursor,
    dry-run, idempotent removal, redaction, and key failure. Database tests
    cover concurrent removal, one-year purge, and active-row protection.

## Consequences

Operators get actionable sender-reputation alerts and a bounded inspection and
removal surface. Listing exposes plaintext addresses only in intentional
operator output. A removed address can be listed again by a later qualifying
provider event, while User Account erasure cannot weaken deployment-wide
sender-reputation protection.

The alert denominator and event classification counters are derived from
durable application evidence rather than ad hoc provider queries. A silent
webhook alert still requires accepted email volume, so an idle tier remains
quiet.
