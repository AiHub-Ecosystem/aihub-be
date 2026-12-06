# ADR-0219: Undeliverable Recipient List

- Status: Accepted; amended by ADR-0225; amended by [ADR-0234](0234-keep-recipient-protection-across-outbox-key-retirement.md) (#2307; implemented)
- Date: 2026-12-02
- Approval: User approval of the recommended options for Q1–Q26 in the #384 design discussion.
- Related issues: [#384](https://github.com/AiHub-Ecosystem/aihub-be/issues/384), [#2237](https://github.com/AiHub-Ecosystem/aihub-be/issues/2237), [#750](https://github.com/AiHub-Ecosystem/aihub-be/issues/750)
- Related: [ADR-0074](0074-transactional-email-outbox.md), [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md), [ADR-0124](0124-one-email-address-has-one-canonical-form.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md)

## Context

AIHUB stops tracking an Email Delivery Request at `provider_accepted`. Repeated
sends to an address that hard-bounces or reports spam raise the rates providers
use to throttle a sender, after which verification and password-recovery mail
stops reaching legitimate users. #750 requires the check to run when a message
is handed to the provider, not only when it is queued.

ADR-0074 already uses "suppressed" for the registration response when the
Authentication email ceiling is full. This list is a different concept, so it
takes the name **Undeliverable Recipient** (`GLOSSARY.md`).

## Decision

1. **Scope.** One list per AIHUB deployment, applied to every Organization,
   Environment and Email Delivery kind, with no exemption for security notices.
   A listed request ends `cancelled` with `cancel_reason = 'recipient_undeliverable'`;
   no caller-facing response changes, so the list cannot be probed.
2. **Key.** An entry is keyed on the normalized address the provider reports in
   a verified event, not on the outbox request the event maps to. The provider
   account is shared across deployments, so each deployment also lists
   addresses that bounced on another; sender reputation is shared too. The
   writer normalizes with `normalizeEmail` before fingerprinting; the
   dispatcher fingerprints the stored recipient as it is, because every
   enqueue path stores the canonical address (ADR-0124).
3. **Storage.** The address is stored as an HMAC fingerprint under one Email
   Outbox key version (the ADR-0096 derivation with its own purpose) and as a
   ciphertext. The fingerprint serves the dispatch lookup; the ciphertext lets an
   operator list entries and lets the writer re-fingerprint an entry before its
   key version is retired. One open row per fingerprint; operator removal closes
   the row, and the closed row is the audit record.
4. **Ordering point.** The lookup is part of the statement that spends a
   dispatch attempt. A listing committed before that statement stops the send
   without spending the attempt; one committed after it leaves the call already
   under way to complete. No additional lock is taken. A lookup that cannot run
   (no keyring, database error) throws, and the request stays queued under its
   lease.

## Consequences

- The check runs after every dispatcher wait, so a listing made while a request
  waited on the rate cap or daily budget still stops it. A request refused here
  has already reserved its daily-budget slot; listed recipients are rare enough
  that this is not refunded.
- A listing whose key version is dropped from the keyring stops matching. Unlike
  the expiring address counters, these rows are not covered by the
  `RetiredKeyVersionLiveError` boot gate; the list writer (#2239) owns
  re-fingerprinting before retirement.
- `recipient_undeliverable` ships as a reader in the release that creates the
  empty table. It is written only once the receiver adds entries, a release
  later (ADR-0128).
- User Account erasure does not remove a matching listing. The list is
  deployment-wide sender-reputation protection, not User Account-owned data.
  Only the operator removal lifecycle closes it (ADR-0225).
