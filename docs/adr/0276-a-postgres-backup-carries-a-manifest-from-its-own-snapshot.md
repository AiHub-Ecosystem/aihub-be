# ADR-0276: A Postgres backup carries a manifest from its own snapshot

- Status: Accepted; #2451 implemented; Restore rehearsal script implemented locally (#2454 stage 1), scheduled workflow and monitoring pending
- Date: 2026-12-19
- Approval: The AIHUB owner accepted the design-session recommendations (Q1–Q19) for #2451.
- Related: [#837](https://github.com/AiHub-Ecosystem/aihub-be/issues/837), [#2451](https://github.com/AiHub-Ecosystem/aihub-be/issues/2451), [#2454](https://github.com/AiHub-Ecosystem/aihub-be/issues/2454), [ADR-0088](0088-prisma-for-control-plane-persistence.md), [ADR-0165](0165-production-availability-and-single-host-risk.md), [ADR-0266](0266-postgres-backups-are-copied-to-a-second-off-host-location.md)

## Context

An hourly dump can be readable yet omit data. Comparing its restored rows with the live database also admits incomplete dumps and rejects valid dumps after legitimate pruning. A scheduled upload can succeed for one retention prefix while another is missing. The producer and the Restore rehearsal need a shared, durable account of what was backed up at a particular Restore point.

## Decision

- Each database exports one read-only repeatable-read snapshot. The Backup manifest records the exact row counts of its dumped application tables and the newest applied `schema_migrations` entry from that snapshot. `pg_dump` imports the same snapshot. The producer counts and dumps sequential databases with at most two direct PostgreSQL connections per database.
- The versioned JSON manifest identifies the source database and host, dump object, actual Restore point, encrypted dump size and SHA-256 digest, and recipient fingerprints. The manifest uses the dump's `age` recipients. Every retention prefix receives the ciphertext dump first and its matching encrypted manifest last. A complete backup requires both objects.
- A failed or partial hourly publication cannot advance the database's durable shrink-guard baseline. Hourly, daily and monthly completion and freshness are independent. Repair uses the existing pair from the original Restore point, and acknowledging a missing period records an accepted gap without creating success evidence.
- The Restore rehearsal validates the pair and compares the restored database against the manifest. Legacy dumps remain available for explicitly selected historical restores; scheduled completeness evidence requires a valid manifest. The versioned contract and acceptance criteria live in #2451 and #2454.

## Consequences

The manifest format must remain readable for the lifetime of retained dumps, including yearly retention. Its encrypted size and digest bind the evidence to one ciphertext object; row counts and the latest migration establish the agreed completeness check. Exact row counts add a full-table read during backup and the exported snapshot adds one direct connection while dumping, so the operational connection inventory and deadline must include them. The same publication contract applies to the independent storage leg in ADR-0266 when #1748 is implemented.
