# Control-plane database

The control-plane schema is described twice, on purpose: `prisma/schema.prisma`
is the shape, and `prisma/migrations/<name>/migration.sql` builds a database.
They are two copies of one thing, so `bun run check:prisma-drift` proves they still
agree, and a renamed column becomes a compile error in the repository that uses
it rather than a surprise at runtime. See
[ADR-0088](adr/0088-prisma-for-control-plane-persistence.md).

The migration files use Prisma's standard directory layout and are configured
in `prisma.config.ts`. `bun run migrate` still applies them through the existing
runner and `schema_migrations` table; each directory name maps to the existing
`<name>.sql` history key. This keeps Production and Sandbox history intact and
needs no baseline. Do not use `prisma migrate deploy`: it would use a separate
`_prisma_migrations` history. The Prisma CLI remains outside the application
runtime and SQL migration runner images. CI builds a separate one-shot signer
image from the same commit, scans and signs its digest, and CD verifies that
digest before passing it to the host. The signer uses the existing owner-role
Vault bundle after each tier's SQL migrations, signs with `db sign
--no-advance-ref`, then grants signature metadata reads to that tier's runtime
roles. A signing or grant failure blocks application cutover. The application
`Image boot` gate still fails if the CLI reaches its image.

## UTC application sessions (#2324)

The shared PostgreSQL pool requests `TimeZone=UTC` in the effective startup
options and verifies the session before lending each new or replacement
connection. Prisma 8 receives that existing `pg.Pool` directly, so runtime,
control-plane write/read, email daily-budget and Operator clients keep one
connection budget per database URL. Conflicting URL timezone options cannot
override this fixed policy; unrelated supported options remain in place,
including driver-inherited `PGOPTIONS` when explicit startup options are absent
or empty. Do not change a managed session's timezone in business code. There is
no new timezone environment variable or schema migration, and no database-wide
or role-wide default change is required.

Verification shares the connection attempt's existing deadline: a checkout
waits at most 250 ms for a slot, the first attempt gets 3 seconds after acquiring
one, and retries finish within 1 second of the original request. A failed,
mismatched, or timed-out verification disposes the connection without running or
replaying business work. Readiness reports the affected dependency unavailable;
existing database-failure translation and unsuccessful Operator billing output
remain unchanged. Internal `postgres_session_verification_failed` diagnostics
contain only pool, connection roles, and the fixed reason `mismatch`,
`query_failure`, or `timeout`, never the URL or driver error text.

Supported transaction-mode PgBouncer tracks `TimeZone` per client and restores it
when assigning a backend. Its backend `connect_query` is not proof of UTC: errors
there are logged and ignored. Keep the existing prepared-statement and timeout
configuration. The database-lane UTC regressions require PostgreSQL 16 and real
PgBouncer rendered from the same template as CI (`v1.26.1-p0`,
`max_prepared_statements=100`); unit fakes alone do not prove backend reassignment.

### Rollout and rollback

Under a separately authorized release, drain incoming requests and background
work before stopping each serving process; wait for in-flight work and close its
pools through normal shutdown. Restart every Production and Sandbox serving and
background process with the updated build, and use the updated Operator build
for all commands. Replace long-lived Operator processes too. Connections remain
lazy and gain the invariant when opened; restarting only one process does not
replace another process's connections. Check affected readiness and bounded
verification diagnostics after restart. PgBouncer deployment and capacity
approval are separate work, not prerequisites authorized by this change.

During mixed-version operation, old processes and their existing or replacement
connections retain the prior limitation. A green probe from a new process says
nothing about old processes. Rolling application code back restores that
limitation; drain and restart consistently, record the rollback interval, and do
not claim full protection during an overlap. No timestamp reversal, schema
rollback, shared default edit, or closed-month recomputation accompanies rollback.

### Historical assessment

Local or CI proof does not establish deployed settings or customer impact.
Investigate history only with separately authorized evidence: identify process
versions and serving intervals, the actual direct/pooler route and role, URL
startup options, database/role settings at that time, and available session
timezone or connection provenance. Current defaults or a timestamp alone cannot
prove a historical session's timezone. Preserve gaps and uncertainty rather than
assuming a constant offset, especially across daylight-saving transitions.

If provenance confirms an affected interval, correlate request IDs and original
usage evidence with its sessions before assessing billing membership or expiry
decisions. Preserve original usage records, adjustments, and closure evidence;
do not shift timestamps, overwrite closures, or recompute closed statements.
Confirmed billing corrections follow [ADR-0097](adr/0097-billing-statements-adjustments-and-closed-months.md)
and its amendments: append an auditable adjustment naming the affected requests
or period, with actor and reason; correct a closed period through the next open
month. This connection rule preserves supplied instants, not the source clock
owned by #1990/#1991 or the adoption-report predicate owned by #2175.
The published pre-fix assessment and its evidence gaps are in
[utc-session-historical-assessment.md](operations/utc-session-historical-assessment.md).

## Elapsed-time deadlines (#2167)

The shared PostgreSQL pool measures local durations in elapsed time. These
decisions clarify the existing budgets in
[ADR-0088](adr/0088-prisma-for-control-plane-persistence.md) and the verification
deadline in
[ADR-0240](adr/0240-utc-sessions-at-the-shared-postgresql-boundary.md).
Deterministic regressions in
`src/common/postgres/postgres-pool-monotonic.spec.ts` exercise the installed
pool through a synthetic transport; they prove pool lifecycle behavior, not a
Production occurrence or end-to-end HTTP latency.

- Measure shared-pool checkout and retry deadlines, UTC verification deadlines,
  retry latency, and starvation-breaker cooldown with monotonic elapsed time.
  Keep the numerical budgets, jitter and backoff, breaker policy, error
  contracts, and business timestamp sources unchanged. This is scoped to the
  shared PostgreSQL pool, not a repository-wide clock refactor.
- Eligibility depends on elapsed time when execution resumes, even if an
  expiry timer has not run. Check before starting a retry, before lending a
  connection, and after UTC verification. An exact deadline is expired
  (`now >= deadline`): a retry scheduled for 245 ms but executed at 270 ms must
  not start; a retry connection completing at 1,005 ms must not be lent.
  Dispose of a late connection and return its slot exactly once. Timers cannot
  promise completion at exactly 1,000 ms while the event loop or process is
  stalled.
- Recheck the original 250 ms acquisition deadline before promoting a queued
  request into a connection attempt. An expired waiter receives the existing
  `P2024` timeout without starting a handshake or gaining a 3-second budget,
  even if its timeout callback has not run. Continue to the next eligible
  waiter, preserving FIFO order among eligible requests.
- If a scheduled retry executes at or after the original 250 ms admission
  deadline, refuse it immediately with the existing `P2024` timeout and return
  its held slot exactly once. Do not wait for the 1-second ceiling. Preserve
  existing handling of connection failures unrelated to an elapsed deadline.
- The deterministic regressions exercise the installed `pg-pool`
  implementation through a controlled synthetic client transport boundary,
  rather than only replacing `Pool.prototype.connect`. They control wall
  time, monotonic elapsed time, and timer delivery independently, and cover
  backward and forward wall-clock steps before a retry and after its timers
  are armed (a forward step must not prematurely refuse eligible work),
  retry admission just before, exactly at, and after the 250 ms deadline,
  delayed callbacks, a valid slow initial handshake, UTC verification on
  initial and retried connections at their 3-second and 1-second boundaries,
  queued borrowers, physical-client disposal, and slot recovery. Local or CI
  evidence does not establish a Production occurrence or deployed settings.

Independent late-success or non-completing callback races inside `pg-pool`
remain tracked by #1391.

## Database test lane ownership

`bun run test:db` and `bun run test:tenant-isolation` use the local services from
`docker-compose.yml` by default: PostgreSQL at
`postgres://aihub:change-me@localhost:5432/aihub`, Redis database 14 at
`redis://127.0.0.1:6379/14`, and Redis database 15 at
`redis://127.0.0.1:6379/15`. Start them and wait for their ownership
healthchecks with `docker compose up -d --wait postgres redis`.

The PostgreSQL healthcheck marks the default admin database (`aihub`) with
`aihub.test_lane_marker=aihub_db_lane_v1`; lane setup and teardown check that
marker on the database named in `DB_LANE_ADMIN_URL` before creating or dropping
any lane database. The Redis healthcheck writes
`aihub:test-lane:owner=aihub-db-lane-v1` to database 0; each test-suite
`FLUSHDB` checks it first. The marker stays outside Redis databases 14 and 15.
Missing or unreadable markers make the lane stop and name the URL setting that
needs correction.

`DB_LANE_ADMIN_URL`, `SANDBOX_TEST_REDIS_URL`, and
`TENANT_ISOLATION_REDIS_URL` can point to another dedicated throwaway service.
The PostgreSQL marker belongs on the database named in `DB_LANE_ADMIN_URL`; the
Redis marker belongs in database 0. Only add them after confirming each server
is dedicated to this lane; do not mark a shared service.

## Local retention query-plan seed

The explicit Prisma seed creates 100,000 synthetic `usage_records` and 100,000
matching `dispatch_attempts`, with timestamps spread across 210 days so a
30-day retention cutoff has expired rows to examine. It runs `ANALYZE` on both
tables afterwards. The command requires `AIHUB_BENCHMARK_SEED=1` and only accepts
the local `aihub` or `aihub_benchmark` database. It replaces only rows whose
request IDs start with `aihub-benchmark-retention-`. Run `bun run migrate` first
so the local schema matches the checked-in migration history.

```bash
AIHUB_BENCHMARK_SEED=1 \
DATABASE_URL=postgres://aihub:change-me@localhost:5432/aihub \
bun run db:seed
```

The Prisma CLI runs this seed only when `bun run db:seed` is invoked explicitly;
it is not part of `bun run migrate`, `prisma migrate dev`, or application startup.

For the synthetic execution-plan baseline across the hot control-plane query
set, use the isolated runner in
[`docs/operations/postgres-query-plan-baseline.md`](operations/postgres-query-plan-baseline.md).

## Changing the schema

1. Edit `prisma/schema.prisma`. Model and field names are the TypeScript names
   the repositories already use; `@map` and `@@map` keep the physical column and
   table names.

2. Bring a database to the current migration state and generate the SQL:

   ```bash
   bun run migrate
   DATABASE_URL=postgres://aihub:change-me@localhost:5432/aihub \
     bun run generate:migration add_your_change
   ```

   The command writes
   `prisma/migrations/<next number>_add_your_change/migration.sql`. It refuses
   to write when the schema and the database already agree, because a
   migration with no statements is a mistake, not a no-op.

3. Review the generated file and hand-edit it. Generation removes the second
   hand-maintained copy of the schema, not the review. This is where you add the
   objects the schema language cannot declare — `CHECK` constraints, triggers —
   and note the migration in the model's `///` comment so the next reader knows
   where to change them.

4. Apply and verify:

   ```bash
   bun run check:migrations      # directory sequence and Squawk migration policy
   bun run migrate
   bun run check:prisma-drift    # the schema and the history still agree
   ```

`bun run check:migrations` runs in `bun run verify` and CI. Each directory must
match `^\d{4}_[a-z0-9_]+$` and contain a readable `migration.sql`. Prefixes
start at `0001` and increase without gaps. Only the exact historical groups in
`scripts/checks/data/check-migration-directories.mjs` may share a prefix. If two
branches picked the same number, rebase and give the new, unapplied migration
the next free number before running it.

The command then runs the pinned Squawk linter. A migration that drops or
renames a column, or adds a required column without a default, must still fail.
Use a rule-specific
`squawk-ignore` only for a reviewed exception, with its reason and approving
issue on the same SQL comment.

The runner records migration keys as `<directory name>.sql` to preserve the
existing `schema_migrations` rows. Keep a migration directory's name stable
after it has been applied.

`bun run check:prisma-drift` uses Prisma's `--from-migrations` diff against a
throwaway shadow database. It reads `AIHUB_DRIFT_CHECK_DATABASE_URL` and
`AIHUB_DRIFT_CHECK_SHADOW_DATABASE_URL` only for that check; client generation
and the application build need no database.

## Expand-only migration contract

The runner applies `prisma/migrations/<name>/migration.sql` in directory-name
order. During rolling deploys, two application versions can use the same
schema, so #693 keeps this contract in `bun run verify` and CI, with Squawk as the
guard:

```text
PERMITTED:  CREATE TABLE, ADD nullable column, ADD ... NOT NULL DEFAULT
FORBIDDEN:  DROP COLUMN, RENAME COLUMN, ADD ... NOT NULL without DEFAULT
```

`ADD COLUMN ... NOT NULL DEFAULT` is permitted because PostgreSQL backfills the
existing rows in the same statement.

The Squawk configuration targets PostgreSQL 16 and assumes each migration runs
inside a transaction, matching `scripts/cli/migrate.mjs`. Its `excluded_paths`
must list the 40 already-applied migration files explicitly; do not use a broad
glob that could hide future files. New migration files remain checked.

The migration runner sets PostgreSQL `lock_timeout` to 30 seconds and
`statement_timeout` to 300 seconds on its connection. #693 therefore excludes
Squawk's `require-lock-timeout` and `require-statement-timeout` rules with that
reason; the runner remains the single owner of these settings. Keep
`prefer-robust-stmts`, `prefer-bigint-over-int`, and
`require-concurrent-index-creation` enabled. If an INTEGER is intentional, or a
regular index is safe because its table is created in the same migration, use a
per-statement ignore with a reason and approving issue. Existing-table indexes
remain subject to the concurrent-index rule. The current runner wraps every
file in a transaction, so support for `CREATE INDEX CONCURRENTLY` in a
non-transactional migration belongs to #283.

When #283 adds a non-transactional migration, mark only that file with
`squawk-disable-assume-in-transaction`; this lets Squawk check retry-safe
statements there while retaining the transaction assumption for other files.

For example, an intentional 32-bit value can use this narrow exception:

```sql
CREATE TABLE bounded_retry_state (retry_count INTEGER NOT NULL CHECK (retry_count BETWEEN 0 AND 1000)); -- squawk-ignore prefer-bigint-over-int -- retry_count is bounded; approved: #693
```

When adding a value to an existing value-list `CHECK`, drop the old constraint
and add the expanded constraint marked `NOT VALID` in one migration file. Squawk
requires a narrow ignore for the drop because this is the reviewed atomic
replacement:

```sql
-- squawk-ignore ban-drop-constraint -- reason: atomically replace the value-list CHECK; approved: #693
ALTER TABLE organizations DROP CONSTRAINT organizations_status_check;
ALTER TABLE organizations ADD CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended', 'pending')) NOT VALID;
```

Validate it in the next migration file, after the first file has committed.
`NOT VALID`
avoids scanning every existing row while installing the new rule, and the new
constraint still governs rows written after it commits. Validation then checks
the old rows under the lighter lock used by `VALIDATE CONSTRAINT`. If the change
removes an allowed value, first remove or update rows that still use it before
validating.

For a genuine contract migration, first ship the additive replacement and
backfill, switch readers, then deploy the destructive cleanup separately days
later. Put a rule-specific ignore on the affected statement with its reason and
approving issue, using the rule identifier Squawk reports:

```sql
ALTER TABLE example DROP COLUMN old_field; -- squawk-ignore <rule> -- reason: old field fully replaced; approved: #123
```

The rule identifier must match the finding; do not suppress a whole file or
rule globally to permit one exception. Review schema changes that Squawk does
not cover, including views, triggers, extensions, and `SET NOT NULL`, separately.

## Regenerating the client

`prisma generate` writes the client to `dist/generated/prisma`, outside `src/`
and outside version control. `bun run type-check`, `bun run test`, and `bun run build`
run it themselves, so a fresh clone and CI never compile against a missing or
stale client. To run it by hand:

```bash
bun run generate:prisma-contract
```

Only infrastructure code may import it, under the `@prisma-client/*` alias.
`bun run arch-check` reports an import from anywhere else, because Prisma types
never reach application or domain code.

The client lives in `dist/`, so `nest-cli.json` sets `deleteOutDir: false`:
Nest would otherwise empty `dist/` on `bun run dev` and remove the client it was
about to need. `bun run build` clears `dist/` itself before it compiles and
generates the client afterwards, so a stale build never survives it.
