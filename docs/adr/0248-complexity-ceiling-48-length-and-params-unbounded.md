# ADR-0248: Complexity ceiling lowers to 48; function length and parameter count stay unbounded

- Status: Accepted; amends ADR-0110.
- Date: 2026-12-10
- Related issue: [#1423](https://github.com/AiHub-Ecosystem/aihub-be/issues/1423)
- Amends: [ADR-0110](0110-source-file-length-and-class-responsibility-ceiling.md)

## Context

ADR-0110 set the `eslint/complexity` ceiling at 64, the then-current maximum
(`loadRuntimeConfiguration`), intending it to shrink. A probe on 2026-12-10
(production `src/` only, specs and `testing/` excluded) found the current
maximum is 59, with only two functions above 40:
`loadRuntimeConnectionEnvironment` (45) and
`UploadSessionService.complete` (59, 204 lines). The ceiling of 64 therefore
constrained nothing. The same probe at the issue's candidate thresholds
found 27 functions over 120 lines and 21 over 6 parameters, concentrated in
transactional repository methods, pipeline/dispatch engines, literal data
builders (OpenAPI path items, Postman collection), DI constructors, and Nest
provider factories. Several related split issues (#1336–#1339) have since
closed; `JwksKeyProvider.resolve` is now complexity 11, and its whole-file
oxlint exemption (whose path no longer even matched the moved file) is dead.

## Decision

1. **Complexity ceiling: 48.** The only offender at 48 is
   `UploadSessionService.complete` (59), split into
   `inspectAndVerifyStored` and `publishVerifiedObject` in the same change.
   The runtime-configuration loader (45) passes unexempted. 48 leaves
   headroom above the second-highest function so the ceiling binds growth,
   not history.
2. **`max-lines-per-function`: none.** ADR-0110's position stands — function
   length follows from complexity. The long functions the probe found are
   predominantly linear transaction scripts and literal data tables (the
   audit-event `shape` mapping, OpenAPI/Postman builders, the single-schema
   config loader); a length cap would force artificial splits of sequences
   whose risk is branching, not lines. The 500-code-line file ceiling and
   the complexity ceiling bound the failure mode directly.
3. **`max-params`: none.** Constructor arity in this codebase signals port
   granularity (deliberately narrow ports), and provider-factory arity is
   Nest-mandated token injection. Grouping collaborators into bags to
   satisfy a count would hide dependencies instead of reducing coupling.

No whole-file exemptions are added for any rule. Data-builder and
composition-root files are handled by the absence of a length/parameter
rule, not by exemption lists; the complexity ceiling applies to them
uniformly.

## Consequences

- New production functions may not exceed complexity 48; the fix is to
  split named steps (the pattern #1339 applied to JWKS resolution), not to
  seek an exemption.
- If a future probe shows the 48 ceiling producing repeated artificial
  splits, revisit the number here rather than exempting files.
- The stale `jwks-key-provider.ts` override is removed from
  `.oxlintrc.json`.
