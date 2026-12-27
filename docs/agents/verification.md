# Running the verification loop

Read this before starting a full `bun run verify` loop, and whenever a run dies with a worker or heap error.

The default `bun run test` and `bun run verify` unit lane uses Bun 1.4.5-canary.20261204.1 with per-file isolation and `--smol`. CI also runs `bun run coverage:unit` with Jest and SWC, in the separate `unit-coverage` job, because its Istanbul report supplies branch records required by the merged-coverage gate. The Jest coverage lane is memory-bound on a developer machine, not worker-bound. `jest.config.cjs` caps it at two workers, and the database lanes run `--runInBand` behind a Postgres advisory lane lock, so two concurrent `bun run test:db` invocations wait for each other instead of interleaving. CI runs the same coverage and database scripts under the same caps, so there is no lower-worker CI mode to fall back on.

Check free memory before running `bun run coverage:unit`. Jest lowers its worker count from measured free memory (`scripts/checks/jest/jest-worker-cap.cjs`: a two GiB per worker budget, never above the two it replaces, never below one) and prints one warning line when it does. With less than 4 GiB free it uses one worker; otherwise it uses two. Proceed with `bun run verify` without asking for confirmation or deferring it solely because free RAM is low. Pin a count with `AIHUB_JEST_MAX_WORKERS` when you know the machine better than the budget does; an unusable value fails at config load, not silently. One worker can still exhaust memory on a saturated host; if that happens, follow the worker/heap-death procedure in `AGENTS.md` and report the run as inconclusive. Setting `NODE_OPTIONS=--max-old-space-size` helps only while physical memory remains; on a saturated host it postpones the crash and makes it larger.

Local handoff needs one passing `bun run check:changed`, not `bun run verify` as well: CI runs every gate `verify` contains, and a spec in `check-changed.spec.mjs` fails when one is missing from `ci.yml`. `check:changed` runs `type-check`, `lint` and the other whole-program gates two at a time when at least 1.5 GiB is free, starts no further one after a failure, and prints each result when the group ends. A spec that reads a file without importing it (a config, a workflow, a document) can escape the changed-file graph, so such a failure can first appear in CI.

One broad unit run at a time is allowed on a machine. `scripts/cli/run-bun-test.mjs` holds a loopback port while the whole lane or a `--changed` selection runs, and a second one waits for up to 15 minutes. A focused spec or directory never waits. The runner starts one worker per free GiB, up to four; CI uses one. On 2026-12-26 four concurrent runs of about 700 MB each filled the 37.6 GB commit limit of a 16 GB machine, and recorded wall times for the lane on that machine ranged from 265 s to 595 s.

## Reading a red CI run

`gh run view <run> --log-failed` shows only the aggregate `CI` job, which holds `STATIC_RESULT: failure` and no cause. Find the failing job, then read its log:

1. `gh pr checks <pr>` (or `gh run view <run> --json jobs`) lists each job with its id; take the one marked fail.
2. `gh run view <run> --job <id> --log`, filtered to the first failing step (`| grep -n -m1 -B5 -A40 'error\|FAIL'`).

## Running one database-lane spec

`bun run test:db` needs a Postgres the lane can prove is AIHUB's. On a machine whose ports 5432 and 6379 belong to another project, run one spec against a throwaway container:

1. Start it on a free port and wait for `pg_isready`: `docker run -d --name aihub-lane-tmp -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres -p 5441:5432 postgres:16`.
2. Mark it as the lane's: `docker exec aihub-lane-tmp psql -U postgres -c "ALTER DATABASE postgres SET aihub.test_lane_marker = 'aihub_db_lane_v1'"`. Without the marker the lane stops with "does not point to an AIHUB-owned PostgreSQL service".
3. Generate the runtime client: `node scripts/generate/generate-prisma-client.mjs --runtime`.
4. Run it: `DB_LANE_ADMIN_URL=postgres://postgres:postgres@localhost:5441/postgres AIHUB_JEST_MAX_WORKERS=1 npx jest --config jest.config.db.cjs --runInBand <spec-pattern>`.
5. Remove the container, then run `bun run lint` before any `bun run verify`: the lane regenerates `dist/generated/prisma` in runtime mode, and lint regenerates the plain client that type-aware lint needs.

Specs that need Redis fail with `ECONNREFUSED` when no throwaway Redis exists; that is the environment, not the code. Do not run the lane while `bun run verify` runs, since both write `dist/generated/prisma`.

`test/db/auth/accounts/user-account-closure-proof.spec.ts` is the User Account closure
and erasure proof for [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288)
and [#656](https://github.com/AiHub-Ecosystem/aihub-be/issues/656). It discovers
account references from the live schema, checks documented opaque-ID retention,
checks invitation replay JSON separately (#2217), and preserves an unrelated
account. A transient foreign-key table, dropped in `finally`, proves the discovery
guard detects a new unhandled reference. It uses a regular table because PostgreSQL
temporary tables cannot reference permanent tables. Run it with
`bun run test:db -- test/db/auth/accounts/user-account-closure-proof.spec.ts` against
dedicated marked Postgres and Redis services, then `bun run verify` for the
default verification loop.

## Running a spec against a real object store

The erasure specs that touch object storage (`test/db/sandbox/end-user-erasure-real-object-store.spec.ts`)
are skipped unless `OBJECT_STORE_TEST_ENDPOINT` names a running S3-compatible
store; they never fall back to the in-memory bucket. In CI the database job
starts one, so a missing store fails the spec there instead of skipping it.
Start the same SeaweedFS the deployment uses (ADR-0199 pins 4.41), beside the
lane's Postgres and Redis:

1. `docker run -d --name aihub-lane-seaweedfs -p 8333:8333 -v aihub-seaweedfs-data:/data chrislusf/seaweedfs:4.41@sha256:43b768cd62b00d132439cda881b93fd1adebf1b315e996e794087743821d771d server -dir=/data -s3 -s3.port=8333 -master.port=9333 -volume.port=8080 -filer -filer.port=8888`
2. `$env:OBJECT_STORE_TEST_ENDPOINT='http://127.0.0.1:8333'` (PowerShell) or
   `OBJECT_STORE_TEST_ENDPOINT=http://127.0.0.1:8333` (POSIX), with
   `OBJECT_STORE_TEST_ACCESS_KEY` / `OBJECT_STORE_TEST_SECRET_KEY` when the
   container has S3 identities configured. A fresh SeaweedFS has none, so S3
   authentication is off and any key is accepted.
3. Run the lane as above, e.g.
   `bun run test:db -- test/db/sandbox/end-user-erasure-real-object-store.spec.ts`.

The spec creates the buckets it writes to, builds the production SeaweedFS
client through its factory, and reroutes only the transport to the lane's
store through `test/support/s3/route-s3-transport.ts` (loopback HTTP only), so
the allowlist and the client's bulkhead are unchanged. Remove the container
and volume when done.

## Multi-commit branch verification

When a pull request delivers multiple ordered commits, every intermediate commit must remain bisect-friendly and compile independently. Run `git rebase --exec "bunx tsc --noEmit" <base>` across the branch range before opening the pull request to verify that intermediate commits do not have broken imports.

## What verify leaves to CI (#1786)

A green `bun run verify` is not the whole gate. Three areas deliberately stay CI-side, each with a named owner; a contributor green on `verify` can still fail CI on them:

- **The database lane** — `test:db`, `test:tenant-isolation`, `coverage:db`, `coverage:tenant-isolation` — and **`check:prisma-drift`** run in CI's `database` job, not in `verify`. CI splits that job in two with `DB_LANE_SHARD` (`jest.config.db.cjs`): `email-wal` is the one spec that waits on real PostgreSQL timeouts, `rest` is everything else; leave it unset to run the whole lane. They need a Postgres the lane can prove is AIHUB's (see "Running one database-lane spec" above) and would make the default loop fragile on machines whose Postgres and Redis belong to another project. Run the lane by hand before handoff when the change touches a database path; `check:changed` selects `test` for Prisma and migration changes.
- **The Jest coverage thresholds** — the `coverageThreshold` in `jest.config.cjs` (lines 83 / branches 74) is enforced by `bun run coverage:unit`, which CI's `unit-coverage` job runs. The branch floor was ratcheted from 72 against the measured unit lane on 2026-12-21 (76.4% branches, 86.15% lines), leaving margin for tooling noise. High-consequence paths are not split into separate Jest thresholds: a path-scoped threshold applies per file, and several files there sit well below the aggregate, so the per-path guard stays the `HIGH_CONSEQUENCE` delta check in `scripts/checks/changed/merged-coverage.cjs`. The decision recorded here is that the threshold stays CI-side: `verify` runs the unit lane without coverage, and adding an Istanbul instrumented run to every local loop would roughly double its cost and run the memory-bound lane on every developer machine for a number the merged-coverage gate already answers. The `coverage` job fails a drop past the agreed margin against the committed baseline, not the absolute floor; the floor still bounds the baseline itself.
- **The commit-message range** — the `.husky/commit-msg` gate runs at hook time, and `bun run verify` never re-checks committed history. CI's `static` job lints the pull request range or the push range through the hook script itself (`scripts/ci/commit-messages/check-commit-messages.mjs`), so a `--no-verify` commit is caught there.

Everything else `verify` covers stays as it is; nothing above removes, weakens, or makes optional a step `verify` already runs.

## Windows cross-drive worktrees and lint-staged backup

On Windows, when a Git worktree sits on a different drive than the primary repository Git directory (e.g. `C:\...` worktree pointing to `D:\aihub-be\.git`), `lint-staged`'s automatic stash backup in Husky's pre-commit hook can fail with `✖ Failed to back up original state!`.

When this happens:

1. Verify staged files directly: `bunx lint-staged`.
2. Run `bun run check:changed`.
3. Commit with `--no-verify`.
4. Validate the commit message immediately with `git log -1 --format=%B | node scripts/checks/hooks/commit-message.mjs`.
