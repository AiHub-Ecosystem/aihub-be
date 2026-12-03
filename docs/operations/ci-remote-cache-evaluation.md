# CI remote task cache evaluation

Status: evaluation completed for
[#1812](https://github.com/AiHub-Ecosystem/aihub-be/issues/1812). No remote
cache is adopted, and `ci.yml` and `cd.yml` are unchanged by this document.

## Decision

**Reject for now, under named reopen triggers.** A remote task cache
(Vercel Remote Cache, Turborepo remote cache, or GitHub Actions cache with
shared task keys) would not shorten CI wall time today. The jobs it can
cache are not on the critical path, and in a single-package repo almost
every pull request invalidates them.

Reopen this evaluation when either trigger fires:

- T1 - The CI baseline from
  [#1798](https://github.com/AiHub-Ecosystem/aihub-be/issues/1798) shows a
  cacheable job (`static`, `build`, or the unit assertion step without
  coverage) as the longest job on the pull-request critical path.
- T2 - The local task cache evaluation
  ([#2223](https://github.com/AiHub-Ecosystem/aihub-be/issues/2223))
  adopts Turborepo. A checked-in
  `turbo.json` makes a remote cache a small addition, so the cost side of
  this evaluation changes.

## Measured basis

Job durations come from the samples recorded on #1798 (run
[46442830525](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/46442830525),
pull request, and run
[46441416400](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/46441416400),
main push, both November 30, 2026, `ubuntu-latest`).

| Job                   | PR run | Main push | Cacheable |
| --------------------- | -----: | --------: | --------- |
| Customer Web contract |  425 s |     466 s | no        |
| Tenant isolation      |  402 s |     405 s | no        |
| Database lane         |  337 s |     425 s | no        |
| Unit tests            |  360 s |     331 s | partly    |
| Image boot            |      - |     318 s | no        |
| Static checks         |   72 s |         - | yes       |
| Build                 |   23 s |         - | yes       |

The unit job combines a Bun assertion step (162 s) with a Jest coverage
step (154 s). Only the assertion step is a cache candidate; coverage feeds
the merged-coverage gate and stays uncached.

The jobs run in parallel, so wall time is set by the longest lane, which is
about 7 minutes and is uncacheable. A perfect cache hit on `static` and
`build` saves runner minutes, not wall time.

Hit rate: Turborepo hashes a task's inputs, and in a single-package repo
the default inputs are the whole package. Any change under `src/` misses
`static`, `build`, and unit tests. The runs that would hit, such as
documentation-only or workflow-only changes, already skip unaffected jobs
by path since
[#1796](https://github.com/AiHub-Ecosystem/aihub-be/issues/1796). The
expected hit rate on pull requests that change source is close to zero.

## Hit rate that would justify adoption

Adopt only when the expected critical-path saving per pull-request run is at
least 60 seconds:

```text
hit_rate × (T_cacheable_longest − T_uncacheable_longest) ≥ 60 s
```

Today the right-hand factor is negative, so no hit rate justifies it. T1 is
the point where the factor turns positive.

## Backend options

| Backend                             | Where artifacts live          | Cost to adopt                                                                 |
| ----------------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| Vercel Remote Cache                 | Vercel, outside GitHub        | Turborepo, a Vercel team, a `TURBO_TOKEN` secret, build output leaving GitHub |
| Turborepo remote cache, self-hosted | An AIHUB-operated cache store | Turborepo, a service to run and secure, a token secret                        |
| GitHub Actions cache, shared keys   | GitHub Actions cache          | No new service; keys derived from task inputs by hand                         |
| Tool-native caches                  | GitHub Actions cache          | No new service; speeds up a task instead of skipping it (see below)           |

Tool-native caches are the first thing to try if T1 fires: `tsc`
incremental build info (already enabled locally through
`node_modules/.cache/typescript/`), linter caches, and Jest's transform
cache, persisted with `actions/cache`. They are content-keyed by the tools
themselves and do not replay a pass result.

## Jobs

Candidates if the cache is ever adopted: `static` (knip, lint, type-check,
arch-check), `build`, `type-check:scripts`, and the unit assertion step.

Always uncached: the database lane, tenant isolation, coverage (including
the Jest coverage step of the unit job), and image boot. These depend on
services, produce artifacts another gate consumes, or prove the deployable
image, so a replayed result is not evidence.

## Invalidation policy

Any adopted cache keys on exact content: the exact `bun.lock` hash for
dependencies, the declared task inputs for tasks, no `restore-keys`, and a
single writer for the dependency cache.

Current deviation: the 11 `Cache Bun packages` steps in `ci.yml` use
`restore-keys: bun-${{ runner.os }}-`, and every job writes. That is a
dependency-download cache rather than a task cache, and
[#1797](https://github.com/AiHub-Ecosystem/aihub-be/issues/1797) collapses
those steps into one composite action. Fix the key policy there, once,
instead of in 11 places now.

## Local verification

`bun run verify` and `bun run verify:summary` are unaffected. A local task
cache is a separate decision, tracked in
[#2223](https://github.com/AiHub-Ecosystem/aihub-be/issues/2223) and blocked by the
local measurement in
[#2218](https://github.com/AiHub-Ecosystem/aihub-be/issues/2218). CI stays
uncached either way, so a clean runner remains the final evidence.
