# Source file length and class responsibility ceiling

Hand-written source files are capped at **500 code lines** (blank lines and whole-line comments excluded), measured by `scripts/checks/structure/check-file-size.mjs`. A file that exceeds the ceiling cannot be added or grown and fails the gate; there is no grandfather list. The only exemptions are the three by-design categories below, each with its stated reason.

Function level: a complexity ceiling starting at the current maximum (64, `loadRuntimeConfiguration`) is enforced by `eslint/complexity` with a shrinking allowlist; nesting depth is capped at 4 (`max-depth`); an infrastructure function above complexity 10 is a review finding. Function length follows from complexity.

Exemptions (with stated reasons): composition roots (`identity.module.ts`), single-schema configuration (`runtime-configuration.ts`, ADR-0075), catalogues (`public-routes.ts`, `OPERATION_CATALOG`). OpenAPI/Postman builders are **not** exempt and are tracked under #421.

A floor is named as a sibling rule: a module file holding a single symbol with one consumer should be folded into that consumer, with exemptions for `public/index.ts` facades (ADR-0067) and small ports (ADR-0073). Enforcement of the floor is deferred.

Cross-links: ADR-0082 (folder-entry ceiling), ADR-0090 (dependency rule).

- Status: Accepted
- Amended by: [ADR-0248](0248-complexity-ceiling-48-length-and-params-unbounded.md)
- Related issues: #637, #706
- Related: ADR-0082, ADR-0090

## Enforcement

- File length: `scripts/checks/structure/check-file-size.mjs` (500 code lines), wired into `bun run verify`.
- Complexity: oxlint `eslint/complexity` at 64 via an override for `src/**/*.ts` (specs/testing excluded), with an allowlist for the remaining depth site.
- Nesting depth: oxlint `eslint/max-depth` at 4 via the same override.
- The "floor" rule stays a review guideline with no check.

## Update (2026-10-21): the grandfathered files are ratcheted

The file-length rule is enforced by `scripts/checks/structure/check-file-size.mjs`, not by an oxlint `max-lines` override. Six hand-written files remain grandfathered: the two OpenAPI and Postman builders, the membership, invitation and email-delivery repositories, and the JWKS key provider. Being on the list used to remove the ceiling entirely. Since [#869](https://github.com/AiHub-Ecosystem/aihub-be/issues/869), the check records each file's code-line count and enforces it:

- it fails when a grandfathered file grows past its recorded count;
- it fails when the file shrinks, until the recorded count is lowered;
- it fails when the file is back under 500 lines, until the entry is removed.

Each grandfathered file's `ponytail:` header links its own split issue (#960 to #965). The three by-design exemptions keep their reasons in the check and are not ratcheted.

## Update (2026-10-25): no grandfathered source files remain

Issue [#962](https://github.com/AiHub-Ecosystem/aihub-be/issues/962) split the last grandfathered repository. The file-size check now enforces the 500-code-line ceiling directly for every hand-written source file, with only the three by-design exemptions above.

## Update (2026-12-08): scope — scripts/ and spec files are outside the file-length ceiling (#1418, #1147)

The 500-code-line ceiling (and the depth/complexity overrides) bind hand-written TypeScript under `src/` outside spec files and `testing/` trees — exactly what `check-file-size.mjs` scans. Two kinds of files are deliberately out of scope:

- `scripts/`: operator tooling and benchmark harnesses. Their length is one-shot tooling economics, not production change risk, and the largest of them (`cli.mjs`) is already being narrowed through the Operator CLI runner seam (#1386–#1388). Bounding them would manufacture grandfather entries without reducing risk.
- Spec files: length tracks scenario coverage in fault-injection and contract suites. Splitting a spec to satisfy a line count breaks the readability of the scenario it proves; the production-code risk the ceiling exists to bound does not apply.

This records the scope the gates already implemented; no file is newly grandfathered and no follow-up split issues are opened.
