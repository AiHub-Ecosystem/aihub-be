# ADR-0084: Bound AI Writing Task 1 image fetches to public HTTPS targets

- Status: Accepted; the Task 1 image URL shape check was amended by [ADR-0102](0102-writing-task1-image-url-shape-check.md); provider evidence and review schedule added 2027-01-02
- Date: 2026-10-09
- Related issue: [#376](https://github.com/AiHub-Ecosystem/aihub-be/issues/376)

Writing Task 1 keeps accepting customer-supplied image URLs from any public host to preserve the current integration contract; images must be publicly readable without signatures or credentials. AIHUB's request schema rejects non-HTTPS URLs, and the AI Writing provider repeats that check before fetching. The provider rejects redirects, resolves all IPv4 and IPv6 answers, rejects the URL if any answer is non-public or special-use, and pins the checked address for the connection. Each fetch is limited to 10 MiB and 10 seconds across DNS, connection, and body download.

This broadens the accepted Task 1 input hosts beyond the sample image's origin in ADR-0060; it does not move the AIHUB sample or change its public-read requirement.

The fetch guard belongs in AI Writing because it makes the outbound request and controls the network position, which may move between VPS hosts. The current provider host has no systemd egress isolation, and its host firewall allows outgoing traffic, so the provider must not rely on host placement to protect internal services. Provider tests will cover private, loopback, link-local, metadata, mixed DNS answers, and redirects to internal targets without probing Production.

This preserves customer-hosted public images while preventing the provider from reaching non-public destinations. A host allowlist or AIHUB-owned upload asset would change the public contract and is not part of this decision.

## Provider evidence and review schedule (2027-01-02)

AI Writing [reports](https://github.com/AiHub-Ecosystem/aihub-be/issues/376#issuecomment-8305624518) the fetch guard live in Production. AIHUB read the
provider's source at the deployed revision
`b5507a29de0f6c09548e30297d96143bd198507a` and confirmed that:

- Every Task 1 route (grading, exercises, Assistant and Vocabulary) fetches the
  image through the guard and sends the model the image bytes, never the
  customer's URL.
- The guard applies the controls above, allows port 443 only, and refuses every
  IP literal, which [ADR-0102](0102-writing-task1-image-url-shape-check.md)
  also does at AIHUB's boundary.
- An image that cannot be fetched or read answers `422 image_unreadable`, and a
  failing vision model answers `429` or `5xx`. Neither returns a grade, so there
  is no text-only grade any more.

The provider's test run for that revision passed. Its Production smoke requests
used an ordinary public chart. Nobody probed internal targets in Production.

The guard runs inside the application. The provider host still allows outbound
HTTPS, so these network assumptions need a review:

- **Owner:** the AI Writing service (`KL0224`).
- **Next review:** 2027-07-01, then every six months.
- **Earlier review:** before or right after a provider host move, a change to its
  outbound firewall, proxy, DNS or IPv6 routing, or a change of the HTTP client
  used for the fetch.
