# ADR-0236: TypeBox migration requires a semantics-first validation spike

- Status: Accepted — migration deferred pending the spike defined here
- Date: 2026-12-06
- Related issue: [#2145](https://github.com/AiHub-Ecosystem/aihub-be/issues/2145)
- Related: [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0134](0134-bounding-an-existing-collection-is-a-breaking-change-accepted-once-under-v1.md), [#1236](https://github.com/AiHub-Ecosystem/aihub-be/issues/1236), [#1667](https://github.com/AiHub-Ecosystem/aihub-be/issues/1667), [#1710](https://github.com/AiHub-Ecosystem/aihub-be/issues/1710), [#1743](https://github.com/AiHub-Ecosystem/aihub-be/issues/1743), [#2139](https://github.com/AiHub-Ecosystem/aihub-be/issues/2139)

## Context

AIHUB currently uses `@sinclair/typebox` 0.34.52 for public schemas and several
validation pipelines. Five open issues request separate validation-performance
changes, but a TypeBox 1.x migration could change parsing semantics, diagnostic
content, generated OpenAPI, and build/runtime compatibility. A compiled check is
not an equivalent replacement for a pipeline that also applies defaults,
decoding, cleaning, or other transformations.

## Decision

Keep the current TypeBox 0.34 dependency and do not partially migrate runtime
validation until #2145's spike is complete. The spike will compare the current
package with one exact TypeBox 1.x version, recorded with the runtime and lockfile,
on the same complete work for a Writing request body, a Speaking v2 provider
response, and OpenAPI generation. Its behavior matrix covers valid and invalid
payloads, wrong types, closed-schema extra fields, defaults, custom formats,
decoding, unstorable text, input immutability, and the distinct replay rules.

The spike must preserve the current public result, including `INVALID_REQUEST`,
its public message, the authenticated-caller `Validation Diagnostic`, and the
pre-parse rejection boundary. OpenAPI differences are classified against both
supported Public API Major Versions; an additive-looking schema diff does not
prove semantic compatibility. Measurements separate one-time compilation from
validation and report cold-start and steady-state latency, throughput, CPU, and
RSS over repeated runs. The candidate must also pass the existing build, test,
and CommonJS runtime compatibility checks; a broad ESM/CJS change requires a
separate decision.

If the candidate preserves behavior, is compatible with the current runtime, and
shows repeatable improvement without material cold-start or memory regression,
#2145 will open a separate implementation issue for an ordered migration and a
guard against new imports of the old package. Otherwise, AIHUB stays on 0.34 and
the five existing issues retain their separate, path-specific work.

## Spike results (2026-12-07)

The comparison used `@sinclair/typebox` 0.34.52 and `typebox` 1.4.8 on Node
22.23.2. Five fresh processes alternated which validator ran first. Each process
measured 2,500 Writing request calls and 200 Speaking v2 question calls after
warm-up, including the request validation/parsing sequence or the Speaking
projection, check, and parse sequence. The figures below are medians across the
five runs; this is a local microbenchmark, not a production SLO.

| Path                 | 0.34.52 p50 / p95 (ms) | 1.4.8 p50 / p95 (ms) | Median throughput (calls/s) |
| -------------------- | ---------------------: | -------------------: | --------------------------: |
| Writing v2 request   |          0.013 / 0.036 |        0.029 / 0.095 |             49,613 / 23,669 |
| Speaking v2 question |          4.128 / 4.968 |        5.282 / 7.348 |                   238 / 185 |

TypeBox 1.4.8 was slower on both complete paths: Writing p50/p95 increased by
about 117%/163%, and Speaking by about 28%/48%. Median one-time validator
compilation was 3.698 ms versus 4.286 ms for Writing and 5.430 ms versus
5.754 ms for Speaking (0.34.52 versus 1.4.8). Median batch CPU time was
109 ms versus 188 ms for Writing and 875 ms versus 1,016 ms for Speaking.
Per-process RSS deltas varied with garbage collection and were not a reliable
comparison: 0.20–1.20 MB versus 0.30–1.10 MB for Writing, and −0.10–4.39 MB
versus −0.08–2.21 MB for Speaking.

For context, #2139's 2026-12-01 local run reported 5.61 ms p50 and 8.04 ms
p99 for the same captured Speaking question fixture and projection. Its p99 is
not directly comparable to this spike's p95. #1743 describes the current
request check-then-parse path; #1236 explicitly defers its compiled-check
benchmark until that repeated pass is removed. This spike measures the existing
complete paths and does not replace that follow-up benchmark.

The valid Writing parse and the valid captured Speaking v2 projection/parse
produced equal values. The probe found no input mutation on those paths. A
custom registered URI format accepted and rejected the same request values. A
small replay-pipeline check using the current `Clone`, `Clean`, `Default`,
`Assert`, and `Decode` sequence removed an unknown member, applied a default,
and rejected a known member of the wrong type on both versions. The replay check
used a representative closed schema rather than the full stored-response
contract.

Parsing and diagnostics were not equivalent. Given a request without its
defaulted `environment`, 0.34.52 returned `environment: "sandbox"` and 1.4.8
omitted the field. On an invalid body with an extra closed-schema field and a
wrong-typed `question`, 0.34.52 reported two field paths; 1.4.8 reported three
AJV-style errors and no `path` property for the existing diagnostic mapper. The
probe consequently produced a `details` key named `undefined` for 1.4.8. This
does not preserve the authenticated-caller validation details or diagnostic
content required by this ADR and #1743.

OpenAPI generation completed for both supported majors. The diff contained 28
entries for v1 and 10 for v2 (also 10 for the latest `openapi.json`). All fell
into three representation changes: `language` became a single-branch `anyOf`,
anchored pattern strings changed from `^(.*)$` to `^.*$`, and tuple-shaped
`audio_extent_ms` lost a redundant `maxItems: 2` while retaining two positional
schemas, `minItems: 2`, and `additionalItems: false`. No semantic change was
identified in these generated schemas; the diagnostic and default differences
above remain behavioral changes.

A Node 22.23.2 CommonJS smoke test successfully loaded TypeBox 1.4.8 with
`require`, compiled a schema, and parsed a value. The initial candidate
application build, type check, and test suite were not completed: earlier checks
stopped at Prisma client spawning and a separate TypeScript run exhausted
memory. A follow-up candidate verification is recorded below.

## Follow-up candidate application verification (2026-12-07)

A later run used the comparison worktree with TypeBox 1.4.8 resolved through the
existing `@sinclair/typebox` imports, on Bun 1.4.6-canary.1 and Node 26.14.0.
`bun run build:verify` passed, compiling 968 files. The full `bun run verify`
stopped at `knip:verify`, which reported `dependency-cruiser` as an unused
development dependency in that worktree, so type checking and tests were run
separately.

`bun run type-check:verify` failed with TypeScript incompatibilities across the
application. Examples include the changed validation error type lacking the
`path` used by current diagnostics, `StaticParse` no longer matching
`StaticDecode`, removed or reshaped schema APIs, and inferred schema values
collapsing to `never` in downstream and application types.

`bun run test:verify` failed: 5,224 passed, 5 skipped, 116 failed, and 84 errored
across 5,345 tests in 643 files. Many errored suites could not resolve
`@sinclair/typebox/errors` through the TypeBox 1.4.8 package. The run also found
behavioral mismatches: runtime configuration diagnostics assume `error.path`,
Writing character-count validation accepted an input the existing contract
rejects, the Speaking multipart fuzz test found a rejection-sanitization
mismatch, and an OpenAPI assertion observed a generated representation change.
Some other failures came from unavailable worktree tooling dependencies, so
these counts are candidate-worktree results rather than a clean CI baseline.

This follow-up confirms that TypeBox 1.4.8 is not usable as a drop-in
replacement. A migration would need an implementation that resolves the type,
runtime, diagnostic, and contract differences, followed by a clean full
verification run. The decision remains to stay on 0.34.52.

The evidence selects staying on TypeBox 0.34.52. This decision closes none of
the five separate performance issues: #1236, #1667, #1710, #1743, and #2139;
all five were confirmed open on 2026-12-07 and keep their existing scopes. No
migration implementation issue is opened. The current runtime and public error
contract do not change, so no `/v2` note is needed for this decision. Any later
migration must preserve the existing error shape or receive its own
public-contract decision.

## Consequences

This decision makes no runtime, dependency, schema, or OpenAPI change. The
recorded spike result supports closing #2145 once this ADR is on `origin/main`;
the five performance issues remain open. The measurements are evidence for a
later migration decision, not a production performance promise.
