# ADR-0232: Organize business modules by feature count

- Status: Accepted — implemented locally on 2026-12-05 under #1579.
- Date: 2026-12-05
- Related issue: [#1579](https://github.com/AiHub-Ecosystem/aihub-be/issues/1579)
- Amends: [ADR-0082](0082-group-repository-files-by-feature-and-purpose.md), [ADR-0090](0090-adopt-layered-clean-architecture-dependency-rule.md), [ADR-0186](0186-graded-request-module-ownership-and-nest-import-direction.md)
- Related ADRs: [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md), [ADR-0136](0136-bounded-public-api-major-usage-buffer.md), [ADR-0208](0208-speaking-result-ownership-erasure-and-job-completion.md)

## Context

Business modules currently organize their layers in different orders. Identity,
Auth, and Writing group code by feature, while Gateway, Metering, and Speaking
group concerns within layers. Identity also retains a module-level domain
folder. The scaffold command and new-module skill describe feature-first
placement only for Identity.

Issue #1579 needs one rule a contributor can apply when extending an existing
module or adding an AI Service. A single-purpose module such as Idempotency
would gain little from an extra feature directory that repeats its purpose.
Modules with several features benefit from keeping each feature's layers
together, as ADR-0082 records for Identity.

The issue's original acceptance criteria offered universal feature-first
placement or a directory-size threshold. The accepted design refines those
criteria to a two-feature threshold. Directory size alone does not determine
the layout.

## Decision

1. **Use feature count to choose the layout.** A module with one feature may
   keep its layers directly under the module. A module with two or more
   features groups each feature's code under its own feature directory, then
   by layer. Create only layers containing behavior, preserving ADR-0090.
   The existing 20-direct-entry ceiling remains a separate directory-size
   constraint.
2. **Cover every existing business module.** The rule applies to all twelve
   modules named by the repository glossary: Auth, Avatar, Content Proxy,
   Gateway, Idempotency, Identity, Metering, Persistence, Secrets, Speaking,
   Uploads, and Writing. The implementation plan must identify how each
   module complies and which modules require migration. Migration may span
   several pull requests, with #1579 remaining open until the last required
   migration is complete.
3. **Preserve existing dependency boundaries.** This decision governs physical
   organization. Existing module ownership, published seams, Nest wiring,
   behavior, and dependency restrictions remain requirements throughout a
   migration. Extending Auth's cross-feature import restrictions to every
   module requires its own decision.
4. **Define features by capability and lifecycle.** A feature is a coherent
   group of behavior serving a recognizable capability with consistent rules
   or lifecycle. This includes business and platform capabilities. An endpoint,
   API version, transport, adapter, or maintenance mechanism alone does not
   establish a separate feature. Multipart and JSON grading can serve one
   grading capability; Avatar upload, replacement, reads, and deletion can
   serve one asset lifecycle.
5. **Place code by ownership.** In a module with multiple features, a feature
   owns its implementation even when another feature consumes it. Genuinely
   module-wide implementations belong under `shared/<layer>/`; `shared` does
   not count as a feature. Module-wide public facades, cross-feature testing
   support, and module composition/wiring files may remain at module level.
   Feature-local specs remain beside their feature's code. Ordinary
   implementation layers belong under their feature or `shared`, replacing
   mixed module-level layers. Classify Identity's existing domain files by
   ownership instead of moving them all into shared code.
6. **Convert before introducing a second feature.** A change that introduces
   the second feature must complete the feature-first conversion before it
   merges, possibly through a preceding preparation pull request. A module
   that later shrinks to one feature may retain feature-first organization.
7. **Review semantic boundaries with existing checks.** Record and review the
   feature classification of all twelve modules, align the scaffold guidance,
   and retain the existing dependency and directory-size gates. This change
   adds no feature manifest or layout checker. Reviewers remain responsible
   for whether named groups are real features; the existing gates do not
   prove semantic layout compliance.
8. **Close the issue after the tree complies.** Closure of #1579 requires an
   accepted rule, aligned repository guidance and scaffold workflows, a
   completed review of all twelve modules and every required migration,
   Writing and Speaking following the same rule, and a successful final
   `bun run verify`. Documentation acceptance alone does not complete the
   issue.

## Module classification

The following classification applies to the current capabilities. Supporting
directories such as `shared`, `public`, and `testing` are not additional
features. A single-feature module need not introduce a feature directory that
repeats its own purpose.

| Module        | Layout        | Feature classification                                                                                                              |
| ------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Auth          | Feature-first | Preserve the existing feature groups.                                                                                               |
| Identity      | Feature-first | Preserve the existing feature groups; assign existing module-level domain files to their owning feature or genuinely shared domain. |
| Writing       | Feature-first | `grading`, `chart-uploads`.                                                                                                         |
| Speaking      | Feature-first | `grading`, `grading-jobs`, `audio`, `questions`.                                                                                    |
| Gateway       | Feature-first | `admission`, `graded-request`, `dispatch`.                                                                                          |
| Metering      | Feature-first | `usage-recording`, `quota`, `billing`, `public-api-usage`.                                                                          |
| Avatar        | Flat layers   | One Avatar asset lifecycle.                                                                                                         |
| Content Proxy | Flat layers   | One practice-content access capability.                                                                                             |
| Idempotency   | Flat layers   | One idempotent execution and replay capability.                                                                                     |
| Persistence   | Flat layers   | One persistence and transaction capability.                                                                                         |
| Uploads       | Flat layers   | One upload-session lifecycle.                                                                                                       |
| Secrets       | Flat layers   | One runtime dependency provisioning capability.                                                                                     |

### Auth

`local-credentials` owns the shared password sign-in sequence, and `verification`
owns Verification Sign-in. `web-sessions` consumes both through their `public/`
facades while keeping Web Session issuance in its own feature.

### Speaking

- `grading` owns synchronous v1/v2 grading, question/Part/Test grading and
  result reads, result ownership authorization/persistence/erasure, and
  grading-specific multipart/JSON preparation. Result ownership remains here
  when async jobs also consume or write it: ADR-0208 establishes that ownership
  also comes from synchronous grading and survives job deletion. This
  placement must preserve the existing atomic job-success and ownership-write
  transaction.
- `grading-jobs` owns submission, polling, claims, processing, terminal
  settlement, recovery, retention, and job erasure. Its durable lifecycle
  establishes the feature independently of its queue implementation.
- `audio` owns caller-uploaded assets, including upload intent, refresh,
  completion, authorized access, retention, and cleanup.
- `questions` owns the local question catalog and sample playback. Sample-only
  audio URL ports and storage belong here, even where their current paths say
  `audio`. The upstream Speaking library served by Content Proxy remains
  separate from this local catalog.

### Gateway

- `admission` owns rate limiting, concurrency limiting, sandbox budgets,
  shedding, and operation suspension. Suspension's control-plane writes and
  request-time refusal belong to this policy owner even when both the pipeline
  and dispatcher consume it.
- `graded-request` owns orchestration of the graded-request lifecycle and its
  completion path.
- `dispatch` owns AI Service invocation and downstream protection mechanisms.

These groups retain ADR-0186's ownership and Nest direction. Quota counters
remain in Metering. A policy does not move into shared code merely because
another Gateway feature consumes it.

### Metering

- `usage-recording` owns request evidence, metering completion, dispatch-attempt
  records, usage retention, and usage-completeness reporting. Retention and
  completeness maintain the record lifecycle and its quality rather than
  establish separate maintenance or reporting features.
- `quota` owns counters, seeding, reconciliation, and the monthly billable usage
  port/adapter used to restore those counters. Reconciliation ports,
  repositories, and scheduling follow the quota owner.
- `billing` owns statements, adjustments, and month closure, preserving the
  financial lifecycle in ADR-0097 and its amendments.
- `public-api-usage` owns collection, flushing, persistence, coverage, and
  reports for Public API major adoption. ADR-0136 distinguishes this adoption
  evidence from billing evidence; these implementations leave the current
  broadly named billing concern and stay together under their own feature.

### Single-feature modules

Avatar upload, replacement, reads, deletion, and cleanup serve one asset
lifecycle. Uploads creation, refresh, completion, verification, and sweeping
serve the canonical upload-session lifecycle. Content Proxy's different skill
routes and upstream adapters serve the same practice-content access
capability. These operations and technical variations do not require another
feature directory.

Secrets provisions runtime dependencies through secret snapshots, connection
configuration, and published providers, including the credentialed S3 client.
The S3 factory remains supporting infrastructure for this capability rather
than becoming a second object-storage feature in this change. Preserve the
shared factory, client lifetime, and public seams required by the runtime
configuration guidance.

## Migration and completion scope

1. Convert Speaking, Gateway, and Metering to their confirmed feature-first
   groups across the layers that actually contain behavior. Keep module-wide
   public/testing support and composition wiring at the permitted module
   level; retain feature-local composition wiring where it already belongs.
2. Classify and relocate Identity's module-level domain files by ownership,
   preserving its existing feature groups and dependency boundaries. Preserve
   Auth's feature groups and existing cross-feature restrictions.
3. Keep Writing's two features and remove the infrastructure placeholder that
   contains only `.gitkeep` under grading. Retain flat layers in the six
   confirmed single-feature modules.
4. Align `AGENTS.md`, affected path-scoped rules and role guidance,
   `.claude/commands/scaffold-module.md`, and `.claude/skills/new-module.md` with
   this record. The repository has no executable module generator or code
   template to update; adding one is outside this change.
5. Update callers, imports, public re-exports, composition roots, specs,
   fixtures, and path-based configuration affected by each move. Search for
   exact source and compiled paths in architecture/data-ownership allowlists,
   compatibility and capacity probes, scripts, and current guidance. Preserve
   validation, error handling, runtime behavior, and existing dependency
   restrictions; do not weaken a gate to admit the new paths.
6. Follow the repository's required verification after each edit batch and
   run the full `bun run verify` before implementation handoff. Review all
   twelve modules against the semantic classification as well as the
   mechanical gates. Keep #1579 open until every required migration,
   documentation update, and final verification is complete.

The complete design was accepted and implemented locally on 2026-12-05. All
twelve modules were reviewed against the classification above. Speaking,
Gateway, and Metering now use their confirmed feature-first groups; Identity's
domain files follow their owners, Writing's empty infrastructure placeholder
is removed, and the six single-feature modules retain flat layers. Repository
guidance, scaffold workflows, callers, public facades, specs, fixtures, and
active path-based tooling follow the new locations.

Speaking's public multipart parser and JSON hook paths remain re-export
facades. Multipart field validation uses the standard `parseRequestBody`
helper while preserving its fixed diagnostics and authenticated field details.
The atomic job-success and result-ownership write remains unchanged.

This local implementation does not record a production deployment or close
#1579 on GitHub. Final handoff remains subject to the verification in step 6.

## Relationship to prior decisions

This decision extends ADR-0082's Identity feature grouping to all business
modules using the feature-count rule, including ownership-based placement of
Identity's module-level domain files. It amends ADR-0090 by adding the physical
layout rule while preserving dependency direction and optional layers.

ADR-0186's layer-first Quota paths are amended to
`src/modules/metering/quota/application/` and
`src/modules/metering/quota/infrastructure/` in the local implementation. Its
module ownership and Nest dependency direction, including the #2034 amendment,
remain in force. Historical decisions and their dated verification evidence
remain intact.
