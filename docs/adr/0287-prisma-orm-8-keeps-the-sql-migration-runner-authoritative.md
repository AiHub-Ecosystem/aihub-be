# ADR-0287: Prisma ORM 8 keeps the SQL migration runner authoritative

- Status: Accepted
- Date: 2026-12-29
- Approval: Approved by AIHUB owner @lengocanh2005it in the design session for [#2705](https://github.com/AiHub-Ecosystem/aihub-be/issues/2705) on 2026-12-29; implementation evidence and Production/Sandbox rollout remain separate.
- Amends: [ADR-0088](0088-prisma-for-control-plane-persistence.md)
- Related: [ADR-0083](0083-email-delivery-transaction-handle-lifetime.md), [ADR-0085](0085-per-tier-blue-green-cutover.md), [ADR-0139](0139-bun-is-the-package-manager-node-stays-the-runtime.md), [ADR-0240](0240-utc-sessions-at-the-shared-postgresql-boundary.md)

## Context

AIHUB uses Prisma ORM 7.10.1 for the generated client, PostgreSQL adapter,
schema and build tooling. Prisma ORM 8.0.1 replaces that client and adapter API
with a contract-first package family and a new PostgreSQL runtime. It also
changes date-only values, optional filters, error codes, transaction options,
raw SQL result declarations and database-signing artifacts. A CLI-only version
change cannot preserve the persistence guarantees in ADR-0088.

The Prisma ORM 8 PostgreSQL upgrade path can read a Prisma 7 schema through
`prisma7Schema()`, but a disposable PostgreSQL 16 replay showed that this
importer does not preserve every physical partial index and RLS policy and
misstates some non-null array columns. Signing that contract failed. Prisma 8
can infer a native contract from the database after the existing SQL runner
replays the checked-in migrations; that contract preserved indexes, checks,
constraints and policies and signed successfully. The supported guide also
describes a later migration-ownership handoff. AIHUB must preserve the existing
SQL migration runner and `schema_migrations` instead.

## Decision

### Package and contract target

Pin Prisma ORM 8.0.1 as one exact, mutually compatible package set: the
development-only `prisma` CLI and the `@prisma/orm-postgres`,
`@prisma/orm-framework`, `@prisma/orm-family-sql`,
`@prisma/orm-target-postgres`, and `@prisma/orm-toolchain` packages. Keep the
existing `pg` driver and add only other runtime prerequisites required by the
official PostgreSQL guide. Do not leave Prisma 7 packages in the completed
package manifest.

Keep `prisma/schema.prisma` as the native Prisma 8 model and column contract.
Bootstrap it from `prisma contract infer` against a disposable PostgreSQL 16
database populated only by replaying the checked-in SQL migrations; preserve
the existing Prisma model names while adopting the inferred physical schema,
including partial indexes, checks and RLS policies. This is a one-time source
conversion, not a build-time database dependency. The SQL definitions remain
unchanged in append-only migration history, and the resulting contract must
not generate or apply business DDL. The exact checked-in native contract must
pass `db sign --no-advance-ref` against a migration-replayed PostgreSQL 16
database. Emit `contract.json` and `contract.d.ts` without a live database as
part of the locked build inputs. Declare PostgreSQL 16 and the PostgreSQL
driver as the required capabilities. The contract comes from the same
immutable release revision as the runtime image and signer.

### Check-expression normalization after signing evidence (2026-12-31)

Production and Sandbox have the same two check predicates as migration replay,
but PostgreSQL prints them with different AND parenthesization. Prisma's
mapped-name declaration adopts the existing physical constraint name and
compares its body byte-for-byte. The Production/Sandbox form therefore signs
those databases but fails a fresh replay; the replay form has the opposite
result.

Keep both mapped-name declarations and every historical migration unchanged.
Add two append-only SQL migrations. The first adds canonical equivalents as
NOT VALID, so the existing validated constraints stay active and the new
checks are enforced for writes without scanning existing rows. The second
validates each equivalent check, then drops and renames the constraints in the
same migration transaction. The only resulting difference is PostgreSQL's
printed expression text; accepted values and N-1 write behavior stay the
same. The SQL runner remains the only DDL owner, and no migration updates
business data.

This narrowly scoped normalization supersedes the earlier blanket rejection
of physical DDL changes only for these two exact predicates. Changes to either
check's accepted values remain out of scope. PostgreSQL's NOT VALID form
enforces new writes without scanning existing rows; validation permits
concurrent updates while it checks existing rows.

The runtime replaces `PrismaClient` and `PrismaPg` with the Prisma 8 PostgreSQL
client constructed from that contract and the existing shared `pg` pool. Keep
one client per distinct connection URL, the existing instrumented pool,
admission/general isolation, pool limits, metrics, UTC verification and
shutdown ownership. Do not add a client-owned or otherwise unbudgeted pool.
All application, Operator, maintenance and test consumers move to the Prisma 8
API in the release. Do not ship both Prisma 7 and Prisma 8 runtime clients.
Any temporary Prisma 7 tooling used during development must be removed from
the completed package manifest.

### Persistence behavior

- Preserve existing SQL text, parameter ordering, locking and conflict
  semantics. Execute approved raw SQL through Prisma 8's raw SQL API with an
  explicit result mapping; do not rewrite business SQL as part of this upgrade.
- Convert Prisma 8 date-only string results to the existing `Date` values at
  the infrastructure mapping boundary. Keep timestamp-with-time-zone values
  and the UTC session invariant unchanged.
- Build optional filters explicitly with Prisma 8's optional-filter API.
  `undefined` cannot broaden a read, update or delete; `null` remains an
  explicit SQL NULL condition. Preserve write behavior for omitted fields.
- Keep the current application-facing uniqueness, foreign-key, serialization,
  availability and retryable error behavior. Translate Prisma 8 runtime errors
  and SQLSTATEs at the persistence boundary; consumers do not depend on new
  Prisma runtime error codes.
- Preserve the transaction handle guard, commit/rollback behavior, one-second
  acquisition bound and five-second transaction budget. Prisma 8 has no
  `maxWait` option and its transaction timeout has different timing boundaries;
  an implementation must prove equivalent behavior at the existing pool and
  transaction boundary. If it cannot, stop and amend this decision before
  changing the guarantee.

### Migration owner and database signing

The existing SQL files under `prisma/migrations/`,
`scripts/cli/migrate.mjs` and `schema_migrations` remain the only migration
owner and deployment ledger. Do not baseline or replay already-applied SQL,
run `prisma migration plan` or `prisma db migrate`, or bundle a business-schema
change into this ORM upgrade.

Use a disposable PostgreSQL 16 database replayed by the existing SQL runner to
produce the Prisma 8 contract snapshot and `db` ref with the locked CLI. Review
and commit those files as auxiliary provenance from the same release revision.
This step does not change migration ownership. After the existing runner
successfully applies all pending SQL migrations for a tier, run Prisma 8 `db
sign --no-advance-ref` against that database using the contract from the exact
release artifact. In Prisma 8, this option writes no ref or snapshot; it writes
only the database signature after verifying the contract. The signature is
supplementary contract evidence and does not decide which SQL files run. The
dedicated signer uses the locked Prisma CLI and the tier's existing owner-role
migration URL. CI publishes it as a separate signer image from the same commit,
and CD verifies and passes its immutable digest. Keep the CLI outside the
application runtime and SQL migration runner images. After signing, the signer
grants the corresponding runtime roles `USAGE` on `prisma` and `SELECT` on
`prisma.signatures`; Production also grants the existing Sandbox reader and
email-budget roles. These grants let runtime clients verify the signature
without adding DDL or grants to the application role.

The existing release sequence is: migrate Production; sign Production;
migrate Sandbox; sign Sandbox; cut over Production; then cut over Sandbox.
A migration or signing failure blocks both application cutovers. An already
committed SQL migration remains committed and may be followed by a retry.

### Rollback and required evidence

Rollback restores the N-1 application against the already-migrated database.
It does not run down-migrations, remove `prisma.signatures`, or rewrite the
signature. The schema must remain compatible with N-1; the old client ignores
the supplementary Prisma metadata. Code merge and Production/Sandbox rollout
remain separately authorized.

Before handoff, the implementation must prove the package set and database-free
contract generation, the custom-runner/signing coexistence, the transaction
budgets and handle lifecycle, unchanged tenant and tier isolation, pool and
PgBouncer behavior, schema/contract drift, the PostgreSQL 16 database lanes,
N-1 compatibility, image boot and `bun run check:changed`. Reuse the existing
control-plane benchmark for Prisma 7/8 comparison without inventing a new
latency threshold; existing pool and timeout invariants remain hard gates.
These are planned checks, not implementation evidence. Any unproven signing,
transaction or pool incompatibility is a blocker, not permission to weaken an
existing guarantee.

## Alternatives considered

- **Change only the Prisma CLI.** Rejected: this leaves the application,
  adapter, contract and transaction behavior on Prisma 7.
- **Use Prisma 8's migration graph as the deployment owner.** Rejected for
  this migration: it conflicts with ADR-0088's accepted SQL runner and
  `schema_migrations` history, and would require a separate ownership decision.
- **Run both Prisma 7 and Prisma 8 runtime clients during a transition.**
  Rejected: it complicates transaction ownership and risks a second pool.
- **Keep importing the Prisma 7 schema as the Prisma 8 contract.** Rejected:
  the replay-and-sign check showed it omits physical partial indexes and RLS
  policies and changes some column nullability, so it cannot sign the current
  database safely. The inferred native schema records those existing objects
  without changing business DDL or SQL migration ownership.
- **Change business SQL while changing the contract source.** Rejected:
  query rewrites and changes to business-rule predicates would add unrelated
  behavior. The later expression-text normalization above preserves both
  predicates' accepted values.

## Consequences

The full upgrade changes every Prisma-dependent consumer and test fixture, not
only the launcher. Contract signing adds a Prisma-owned metadata schema and
supporting files. The append-only migration history preserves all prior
definitions and adds only the two staged, semantics-preserving check
normalizations above. The replay and signing proof passed on disposable
PostgreSQL 16. The new transaction API still must fit AIHUB's timeout and
handle-lifetime contracts; those proofs gate runtime implementation and
release readiness.
