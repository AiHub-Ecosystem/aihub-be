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

## Consequences

This decision makes no runtime, dependency, schema, OpenAPI, or issue-status
change. The spike is evidence for a later migration decision, not a production
performance promise and not permission to close the five existing issues.
