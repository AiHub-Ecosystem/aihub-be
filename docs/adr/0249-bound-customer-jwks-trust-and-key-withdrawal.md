# ADR-0249: Bound the customer JWKS trust window and define signing-key withdrawal

- Status: Accepted; amends ADR-0114 and ADR-0187; release held pending rollout prerequisites (#503).
- Date: 2026-12-10
- Related: [#503](https://github.com/AiHub-Ecosystem/aihub-be/issues/503), [#402](https://github.com/AiHub-Ecosystem/aihub-be/issues/402), [#75](https://github.com/AiHub-Ecosystem/aihub-be/issues/75), [#1900](https://github.com/AiHub-Ecosystem/aihub-be/issues/1900), [#1811](https://github.com/AiHub-Ecosystem/aihub-be/issues/1811), [#2304](https://github.com/AiHub-Ecosystem/aihub-be/issues/2304), [#1714](https://github.com/AiHub-Ecosystem/aihub-be/issues/1714), [#365](https://github.com/AiHub-Ecosystem/aihub-be/issues/365), [ADR-0091](0091-bounded-cancellable-jwks-resolution.md), [ADR-0114](0114-bounded-identity-cache-tiers.md), [ADR-0187](0187-authenticate-identity-cache-entries-before-use.md), [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md)
- Amends: [ADR-0114](0114-bounded-identity-cache-tiers.md), [ADR-0187](0187-authenticate-identity-cache-entries-before-use.md)

## Context

Organizations that verify Signed User Assertions publish a customer JWKS
source. The boundary left the trust decision underspecified: a URL could name
any HTTPS port, a removed key remained accepted for up to 24 hours while the
source was unreachable, a successful purge was presented ambiguously, disabling
or releasing the configuration silently moved the Organization to unsigned
Declared User IDs, there was no operator path to withdraw a compromised key
while the identity provider was down, the key set had no count bound, and a
refresh that lost its coordination right could overwrite a newer key set.

ADR-0114 and ADR-0187 already set the 15-minute fresh and 24-hour stale
ceilings, the cache-integrity rules, and the read-before-write rollout rule.
This ADR narrows the accepted inputs and states the window, fencing, and
emergency policy without rewriting those records.

## Decision

### URL boundary

A customer JWKS URL uses HTTPS with no embedded credentials and port 443,
explicit or implicit. The Identity domain owns one predicate used by both the
owner save path and operator provisioning, and the remote fetcher applies it
before DNS resolution or any network I/O. Any other port returns the existing
unsafe-URL classification, so a rejected URL cannot reveal whether a port is
open. Origin equality with the issuer is unchanged.

### Document bounds

The shared parser accepts at most 16 public keys in the document, counted
before key selection, plus the existing 64 KiB remote byte ceiling as an
independent bound. A document above either bound is rejected whole with the
existing invalid-JWKS classification; there is no truncation, filtering, or
"first 16" selection. The bound applies at owner save, operator inline
provisioning, remote fetch, stored-row mapping, Redis read-back, and assertion
verification. A stored value the bound rejects is an unrecognized or corrupt
value under the existing safe-read rules, not a silent downgrade. Duplicate-kid
selection, RSA strength, and CryptoKey memoization remain separate decisions
(#1811, #2304, #1714).

### Freshness window and clock scope

A successful source parse or fetch completion creates one window: fresh for at
most 15 minutes and usable for at most 24 hours from that completion. The 24
hours is one absolute deadline, not 15 minutes plus 24. Jitter may shorten
either boundary but never lengthen it. A failed refresh, repeated cache read,
retry, slow write, process pause, or wall-clock rollback must not move either
boundary forward.

Per-process freshness is anchored to elapsed monotonic time with a wall-clock
floor, so a backward wall-clock movement cannot open a new window.
Authenticated shared entries carry absolute wall-clock deadlines, and Redis
storage expiry is absolute. Both rely on reasonably synchronized application
and Redis clocks. This decision does not guarantee the ceiling under arbitrary
clock skew or under a party able to tamper with Redis beyond the integrity
limits already recorded in ADR-0187.

### Publish fencing

A refresh acquisition carries an owner identity and the configuration
generation. Publication is accepted only from the current owner and generation
on all three paths: the shared cache write, the process-local last-good entry,
and direct use by a request waiting on that refresh. A late writer that lost
its coordination right cannot overwrite a newer key set or restore an older one
after an observed generation advance, including after a later Redis outage.
The guarantee holds once pre-fence writers have drained; a mixed-version
release in which older writers can still publish must complete that drain
before the guarantee is claimed. The process-local fence is process-wide: an
observed invalidation for any one Organization also fences that process's
outstanding refreshes for other Organizations, whose callers then re-read the
current cache state. That conservative blast radius trades unrelated cache
misses for bounded fence state; the shared Redis check remains per-Organization.

### Availability is not immediate revocation

While a source is unreachable, a previously accepted key remains usable to its
absolute deadline. That is a deliberate availability choice, not a revocation
promise. Advancing the shared generation without a durable configuration change
stays a bounded cache operation and is not presented as immediate fleet-wide
revocation.

### Emergency withdrawal and broad containment

The operator inline-key path (`identity:set --public-keys-file`) is the narrow
withdrawal action. It keeps the configuration active and in signed mode,
preserves issuer, allowed algorithms, maximum assertion TTL, and status unless
explicitly changed, applies an expected-revision precondition when supplied,
writes the normal Organization Audit Event with the trusted key thumbprints,
and advances the durable cache version. It makes no request to the identity
provider, but it still requires trusted replacement keys obtained through an
independent channel and the control plane plus Redis.

Operators verify the durable stored configuration, version, and audit event
rather than a successful cache delete. If the cache purge fails after the
commit, the save is durable: re-read the configuration before retrying, and
never roll back to the compromised key set automatically. Restore the remote
source only as a separate change, after independent validation.

When no trusted replacement key set exists, Organization suspension
(`org:suspend`) is the broad containment. Disabling or releasing the
configuration is not containment: it permits Declared User IDs and is a
downgrade.

### In-flight boundary

After the durable change becomes visible, new requests use it; requests already
past the final configuration or admission check may finish. No atomic
fleet-wide cancellation is claimed. Suspension refuses new requests, but its
cached surfaces are bounded, not instantly cleared.

## Consequences

Customers receive a stated maximum trust window, key bound, port rule, and
rotation overlap. A removed key may still verify until its absolute deadline
while the source is unavailable, so shortening the window depends on the
operator withdrawal path or broad suspension. Rotation must keep the overlap
within 16 keys, and a fixed cache wait is not proof of adoption. During a
mixed-version release, the fencing guarantee is not claimed until pre-fence
writers drain. The existing 15-minute and 24-hour values are unchanged.

## Rejected alternatives

- Adding a new public error code for port or size refusals; the existing
  unsafe-URL and invalid-JWKS classifications are reused, so no public contract
  major is needed (ADR-0127).
- Truncating an oversized document or selecting the first 16 keys; silent
  selection changes which key can verify.
- Treating 15 minutes and 24 hours as additive, or renewing the window on a
  failed refresh, cache read, or clock event.
- Presenting a purge, a cache-only generation advance, or disable/release as
  immediate fleet-wide revocation.
- Automatic rollback to a previous key set after a failed purge; recovery must
  not resurrect compromised keys.

## Rollout and release hold

Enforcement is prepared, not deployed. Before the new bounds take effect:

- No production inventory has been performed and no compatibility exception is
  approved.
- A separate authorization is required for a read-only inventory of affected
  stored rows, issuer reservations, and every current and rollback reader.
- Incompatible rows are repaired only through a separately approved operator
  action. Never silently rewrite a URL, truncate a key set, disable a
  configuration, or grandfather it.
- Confirm the configuration write path remains usable before enforcement.
- ADR-0128's read-before-write rule governs any new stored value or Vault
  document key; ADR-0127's contract rule governs the absence of a new public
  error code.

## Out of scope

#1811 duplicate-kid acceptance, #2304 RSA modulus floor, #1714 CryptoKey
memoization, #365 AIHUB's own User Access JWT signing-key rotation, and any
production deployment, configuration write, cache deletion, or data migration.

## Confirmation

Approved during #503 for documentation and implementation. This record does not
authorize production enforcement or a configuration write; the release remains
held until the prerequisites above are separately approved.
