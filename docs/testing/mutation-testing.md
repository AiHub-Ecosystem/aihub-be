# Nightly mutation testing

The nightly StrykerJS run mutates 22 files covering the crypto core and every
policy listed in [#2153](https://github.com/AiHub-Ecosystem/aihub-be/issues/2153).
`stryker.config.cjs` owns the target paths. Its five independent nightly shards
each enforce the same 95% mutation-score floor.

| Shard        | Targets | Covered decisions                                                              |
| ------------ | ------: | ------------------------------------------------------------------------------ |
| `core`       |       7 | API keys, fingerprints, canonical JSON, errors, opaque tokens, envelopes       |
| `admission`  |       6 | Graded admission, shedding, rate windows, Sandbox budgets, quotas, retry hints |
| `dispatch`   |       1 | Gradient2 adaptive origin concurrency                                          |
| `auth`       |       4 | Refresh rotation, MFA, caller groups, daily email budgets                      |
| `boundaries` |       4 | Membership admission, provider text, cursors, End-User IDs                     |

All 15 issue-listed policies extend the original seven targets. Their paths follow the current
feature-first layout. `error-code.ts` contains only constants and types and
generates no mutants.

The workflow runs at 04:23 UTC and supports manual dispatch. It does not run on
pull requests. Stryker writes JSON and HTML reports to `temp/mutation-testing/`,
which the workflow uploads as a 90-day artifact even when the mutation step
fails. Each shard has a 20-minute timeout and a separately named artifact.

Before invoking the TypeScript checker, the job generates the Prisma and
Kysely types consumed by the repository-wide `tsconfig.json`.

Jest related-test selection runs tests associated with each mutated file.
`coverageAnalysis` stays disabled. A local attempt with `perTest` on December 6,
2026 failed during the dry run with missing coverage results for 38 test files.
Sharding bounds the cold-run work.

The sandbox excludes `temp/**`, which holds reports and transient operator-test
fixtures. Those files are never mutation inputs and may disappear during a run.

Incremental results are stored in `temp/mutation-testing/incremental.json` and
cached separately for each shard. The cache key includes source, tests, scripts,
TypeScript and Jest configuration, Stryker configuration, and the dependency
lockfile. Changed inputs trigger a fresh run so a changed helper cannot leave a
cached survivor or kill unexamined. An unchanged nightly reuses its results.

Run `bun run test:mutation` locally for all targets. To run one nightly shard,
set `AIHUB_MUTATION_SHARD` to a shard name before invoking that command. An
unknown name fails at configuration load. Use Stryker's `--force` option when
invoking Stryker directly to regenerate an incremental baseline.

## Historical baseline — 2026-11-11

The initial report generated 231 mutants. Tests killed 74 and 59 survived; the
TypeScript checker rejected 98 mutants at compile time. The added API-key and
cipher tests killed 55 of those initial survivors. In the post-triage report,
the checker again rejected 98 mutants, which are excluded from the mutation
score denominator. Tests killed 129 of the 133 executable mutants and 4
survived, for an overall score of 96.99%. The run selected 142 related tests
and had no timeouts.

| Issue-listed area                           | Mutation target                      | Killed | Survived |   Score |
| ------------------------------------------- | ------------------------------------ | -----: | -------: | ------: |
| API key generation and parsing              | `api-key.ts`                         |     31 |        0 | 100.00% |
| Idempotency fingerprinting                  | `idempotency-fingerprint.ts`         |      2 |        0 | 100.00% |
| Canonical JSON serialization                | `canonical-json.ts`                  |     31 |        3 |  91.18% |
| Error code registry and HTTP status mapping | `error-code.ts`, `error-registry.ts` |      5 |        0 | 100.00% |
| Opaque token issuer                         | `opaque-token-issuer.ts`             |      6 |        0 | 100.00% |
| Email payload cipher envelope               | `envelope-cipher.ts`                 |     54 |        1 |  98.18% |

The nightly run fails if the overall score falls below 95%. The floor is below
the triaged baseline while still detecting a meaningful regression.

## Historical equivalent mutants

These four survivors were reviewed against the implementation and recorded as
equivalent:

- `canonical-json.ts:48–49`, mutants 63, 65, and 66: `canonicalize` throws for
  `undefined`, functions, and symbols; every value it returns is JSON
  serializable, so this `JSON.stringify(...) === undefined` branch is
  unreachable.
- `envelope-cipher.ts:154`, mutant 161: the key ID regex `{1,64}` already
  rejects an empty string, so the explicit `length === 0` check is redundant.
  The redundant check was removed for #2153, with empty-ID rejection retained
  in the cipher tests.

### Nightly policy shard triage (#2367)

- `auth-caller-group.ts:20, 42`: `String.prototype.split()` always produces
  index `0`, so the `= ''` / `?? ''` fallbacks required by
  `noUncheckedIndexedAccess` are unreachable.
- `auth-caller-group.ts:23`: `URL` canonicalization ensures `tail` after `::`
  is either empty or non-empty hex groups; any trailing empty element from
  `''.split(':')` sits past the `/64` prefix `words.slice(0, 4)` and does not
  change the returned group.
- `mfa-policy.ts:32`: iterating `offset` over the symmetric set `[-1, 0, 1]`
  checks the same three steps (`counter - 1`, `counter`, `counter + 1`) under
  both `counter + offset` and `counter - offset`.
- `mfa-policy.ts:65`: HMAC-SHA1 always produces a 20-byte `Buffer`, so
  `digest[digest.length - 1]` is never `undefined` (`noUncheckedIndexedAccess`
  guard).
- `mfa-policy.ts:83` (`encodeBase32` trailing `if (bits > 0)`): both callers pass
  exact multiples of 5 bytes (10 and 20 bytes), so `bits` always ends at `0`;
  the unreachable branch was removed for #2367.
- `gradient2-concurrency-limiter.ts:63`: when `rttMs === this.longRtt`, the
  EWMA expression `this.longRtt * (1 - factor) + rttMs * factor` evaluates to
  `this.longRtt`, making `<` and `<=` equivalent.
- `gradient2-concurrency-limiter.ts:149`: when `demandQueued` is `true`,
  `release()` passes `load = Math.max(inFlight, limit.getLimit())`, which is
  always `>= estimatedLimit / 2` for `estimatedLimit >= 2`, so the low-load
  branch `inFlight < this.estimatedLimit / 2` is already `false` regardless of
  `!demandQueued`.
