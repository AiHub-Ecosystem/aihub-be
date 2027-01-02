# ADR-0250: Require route-level successors before Public API major retirement

- Status: Accepted by the AIHUB owner on 2026-12-09 in the design discussion for [#2129](https://github.com/AiHub-Ecosystem/aihub-be/issues/2129). Backend implementation follows [spec #2386](https://github.com/AiHub-Ecosystem/aihub-be/issues/2386). Customer Web migration and the later retirement release remain pending.
- Date: 2026-12-09
- Amends: [ADR-0127](0127-public-api-uri-major-versioning.md), [ADR-0143](0143-public-v2-serves-ai-writing-v3-grading.md) decision 4
- Amended by: [ADR-0292](0292-retire-v1-speaking-grading-early.md) — one route can retire before its major.
- Related issue: [#2129](https://github.com/AiHub-Ecosystem/aihub-be/issues/2129)
- Related: [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md), [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md)

## Context

ADR-0127 versions the whole Public API and requires a successor major before a
previous major is retired. The current `/v1` registry names `/v2` as its major
successor, but `/v2` does not contain successors for several authentication,
Organization, account, Sandbox, and upload routes. The Integration Guide also
documents `/v2` Speaking and Writing flows that still call `/v1` upload routes.

The runtime currently derives the major from any `/vN/...` route and emits a
major-level successor link. This makes a route with no replacement appear
migratable. The OpenAPI builder also omits major-level lifecycle metadata, so a
client reading only `openapi/v1.json` cannot discover the runtime sunset.

## Decision

1. **Retirement invariant.** `/v1` may be retired only when no supported flow
   in the Customer Web, the Integration Guide, or a supported integrator still
   depends on a `/v1` route. Each route family receives either a concrete `/v2`
   route successor before sunset or an explicit decision to retire with `/v1`
   and a recorded client impact.
2. **Major and route successors.** The `/v2` entry in `PUBLIC_API_MAJORS` is a
   major successor. Each route or operation separately records its route
   successor. The route catalog and operation catalog are the source of truth.
   A generated compatibility matrix exposes the successor operation, caller,
   OpenAPI location, Integration Guide section, Customer Web dependency, and
   rollback target.
3. **Successor paths and semantics.** A default successor maps `/v1/` to
   `/v2/` while preserving the remaining path, method, authentication,
   request and response semantics, and operation ID. An exception needs its own
   decision. Uploads in both majors use the same asset identity and publication
   records. An asset created through either major remains usable by both majors
   during dual-run, subject to the same Organization, End-User ID, and
   Environment checks. This amends ADR-0143 decision 4 and its rejected
   alternative: `/v2` Writing and Speaking flows no longer depend on `/v1`
   upload routes, while `/v1` uploads remain available during dual-run.
4. **Lifecycle headers.** Until a route successor exists, `/v1` routes keep
   the major-level `Deprecation` and `Sunset` headers but do not receive a
   `Link: rel="successor-version"` that names `/v2`. A route with a successor
   links to its operation-specific documentation anchor. The earlier-date rule
   remains in force when route-level and major-level sunset metadata coexist.
5. **Retirement responses.** A known retired route returns `410` with
   `API_VERSION_RETIRED` and its route successor or a null successor. An
   unknown path or method under a retired major returns the major successor
   documentation when one exists. If no successor was decided, the error omits
   successor documentation and states the client impact in the published
   contract. The response remains distinguishable from `NOT_FOUND`. A
   retiring release removes the retired major's served handlers and OpenAPI
   document; its catalog records stay only as retirement metadata for these
   responses. This clarifies ADR-0127's "removes the major's routes" wording.
6. **OpenAPI lifecycle.** Every supported superseded major document exposes a
   generated `x-api-major-lifecycle` document extension containing
   `deprecationAt`, `sunsetAt`, `successorMajor`, and successor documentation.
   Existing `x-deprecated-sunset` remains the route-level override. Generated
   metadata dates and successor values must match `PUBLIC_API_MAJORS` and the
   runtime headers. `openapi/v1.json`, `openapi/v2.json`, and
   `openapi/majors.json` are regenerated together.
7. **Rollout and rollback.** The migration follows `expand`, `migrate`,
   `verify`, and `contract`. First publish the successors. Then migrate the
   Customer Web and update the Integration Guide. Next verify traffic,
   contract tests, and the compatibility matrix. Only then may a release retire
   `/v1`. `/v1` remains available throughout migration so Customer Web can
   roll back to its previous client.
8. **Retirement extension.** If a supported dependency remains at the 90-day
   or 30-day pre-sunset check, the owner uses ADR-0127's explicit extension
   process. The new date is published, the extension has an owner decision, and
   the retirement procedure restarts. `/v1` is never silently retained.
9. **Ownership and evidence.** The backend owns the route catalog and generated
   compatibility matrix. Customer Web owns a manifest of routes used by its
   BFF. The repositories link their changes by PR or issue. Retirement evidence
   includes the Customer Web change, deployment or contract-test proof, the
   supported-flow dependency check, and the rollback target.
10. **Workstreams.** Implementation is split into ADR and glossary, route
    catalog and runtime behavior, OpenAPI artifacts, Integration Guide and
    changelog, Customer Web migration, and retirement-gate workstreams.

## Consequences

Clients receive an honest migration signal for every `/v1` route. `/v2` flows
can complete without hidden `/v1` dependencies once their upload and control
plane successors ship. The route catalog carries more lifecycle metadata and
the release gate must validate a generated matrix, runtime headers, OpenAPI,
documentation, and Customer Web together.

The design intentionally keeps compatible request and response semantics for
the first control-plane and upload successors. A later breaking change still
needs its own major-version decision.
