## Agent skills

### Issue tracker

Before filing or editing an issue, read `docs/agents/issue-tracker.md`: every open issue carries a milestone, one triage role, and a priority, and `node scripts/checks/hooks/check-issue-triage.mjs` must pass. Issues and specs live in GitHub Issues; use the `gh` CLI.

### GitHub language

All content pushed to GitHub — commit messages, issue/PR titles and bodies, comments, reviews — must be written in English. Local chat may stay in the user's language.

### Commit messages

Every commit header is Conventional Commits: `type(scope): subject`, where type is one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`. The scope is optional and lowercase; a breaking change adds `!` before the colon; the header is at most 100 characters. `.husky/commit-msg` enforces the header, and merge, revert, and `fixup!`/`squash!` commits are exempt.

### Triage labels

Use the five canonical labels documented in `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repo. See `docs/agents/domain.md`.

### Role ownership

Read `.claude/agents/` for role ownership before changing a path owned by another role. Where two roles claim one path, the narrower claim wins: a `*.controller.ts` file belongs to `api` even when it sits inside another role's module, and the module role keeps everything else under it. This resolves the overlap between `api`'s `src/**/*.controller.ts` and `identity`'s `src/modules/identity/**`. Update `.github/CODEOWNERS` in the same change whenever role ownership changes, so the two cannot drift (#1746).

## AIHUB engineering context

### Canonical source order

Read the smallest relevant source before changing code:

1. `src/contracts/` and `src/catalog/` for executable public API behavior; `openapi.json` and `/docs` are generated from source. Use `docs/integration-guide.md` for customer integration guidance.
2. `docs/superpowers/specs/2026-09-07-aihub/01-context-and-stack.md` through `11-open-questions.md` for runtime decisions.
3. `docs/adr/` for the accepted decisions touching the area you are changing. An accepted ADR outranks a spec or draft that predates it; read the record's `Status:` and `Amends:` lines before treating one as current, and record a conflict rather than silently overriding it.
4. `CONTEXT.md` for the short glossary and current blockers.
5. `.claude/rules/` for path-scoped implementation constraints.

The frozen D1 design and handoff record is archived at `docs/history/aihub-deliverable-1-historical-contract.md`; use it for historical rationale, not as the active runtime contract.

If an older architecture draft conflicts with an implementation spec, record the conflict in the change summary and follow the implementation spec — unless an accepted ADR says otherwise, in which case follow the ADR.

### Source boundaries

- AIHUB is one NestJS/Fastify application, not a monorepo.
- Business modules use `presentation -> application -> domain`; infrastructure implements application ports and points inward.
- Choose business-module layout by feature count (ADR-0232, #1579). A module with one coherent capability may keep `<module>/<layer>/`; a module with two or more features uses `<module>/<feature>/<layer>/`. A feature has consistent capability rules or a lifecycle; endpoints, API versions, transports, adapters, and maintenance mechanisms alone are not features. Convert before merging a second feature; a module that later returns to one feature may retain feature-first layout. Create only layers containing behavior, without empty folders or `.gitkeep` placeholders. Keep feature-owned implementations and specs with their owner even when another feature consumes them; genuinely module-wide code belongs under `shared/<layer>/`. Module-wide `public/`, `testing/`, and composition files may stay at module level; preserve feature-local composition roots. `shared`, `public`, and `testing` do not count as features. Review semantic ownership against ADR-0232; the existing checks enforce dependency direction and size, not feature meaning.
- Auth, Identity, Writing, Speaking, Gateway, and Metering use feature-first layout. Identity uses `src/modules/identity/<feature>/<layer>/`, including its owned domain rules. Speaking groups `grading`, `grading-jobs`, `audio`, and `questions`; Gateway groups `admission`, `graded-request`, and `dispatch`; Metering groups `usage-recording`, `quota`, `billing`, and `public-api-usage`. Avatar, Content Proxy, Idempotency, Persistence, Privacy, Uploads, and Secrets retain flat layers for their single capability. Use cases, ports, policies, and their specs live in `application/`; controllers, guards, decorators, and route specs in `presentation/`; repositories, adapters, and adapter specs in `infrastructure/`; pure owned rules in `domain/`. Every layer folder and each direct concern subfolder holds 20 direct entries or fewer; split a crowded concern before it exceeds that ceiling. Directory size is separate from the feature-count rule.
- Auth code is grouped by feature at `src/modules/auth/<feature>/<layer>/`; controllers and feature-local route specs live in each owning feature's `presentation/`, while cross-feature Auth HTTP specs live under `auth/testing/http/`. Cross-cutting presentation helpers live under `auth/shared/presentation/`; other cross-cutting implementations live under `auth/shared/<layer>/`. Cross-feature dependencies use the target feature's `public/` facade or application `*.port.ts`; shared implementations are kept under `shared/` instead of imported from another feature's private layer. `shared/` may import a feature's application port or `public/` facade, never its private layers. The dependency-cruiser rule `no-auth-cross-feature-internal-import` (#1703) enforces these directions: a feature's production code may import its own files freely, another feature only through its `public/` facade, an application `*.port.ts`, or `auth/shared/`; files at the Auth root (module and operator composition roots) and under `auth/public/` sit outside the feature rule, as do specs and `auth/testing/` sources. Auth keeps the Identity ceiling: each feature-layer folder holds 20 direct entries or fewer, so split a crowded one into subfolders by concern.
- Hand-written `src/` non-spec TypeScript files are capped at 500 code lines (ADR-0110; `scripts/` and spec files are out of scope there), where a code line is a non-blank line that is not a whole-line comment. `check:file-size` holds exactly three by-design exemptions, each with its stated reason in the check: the Identity composition root, the single-schema runtime configuration (ADR-0075), and the route catalogue. There is no grandfather allowlist: a file over the ceiling fails the gate, and no header comment waives it. The `ponytail:` and `shortcut:` markers still in the tree record other limits — sweep depth, process-local ceilings — never file length; every marker has a row with its outcome in `docs/agents/marker-ledger.md`, and `check:marker-ledger` fails on a new marker without one.
- Keep scripts under `scripts/{cli,ops,generate,checks,ci,runtime}/` by purpose. Group CLI specs under `test/cli/` and integration specs under `test/integration/`; shared setup and cross-cutting specs may stay at `test/` root. Keep each root at 15 direct entries or fewer — the six scripts roots, the Operator CLI root (`src/cli/`), and the test roots this paragraph names (`test/` itself, `test/cli/`, `test/integration/` and `test/db/`). Group Operator handlers and their colocated specs under `src/cli/{commands,sweeps,clients,shared}/`, owned by `infrastructure`. `check:folder-entries` (#1347, #1507, #1829) measures exactly those eleven roots — `scripts/{ci,cli,generate,checks,ops,runtime}` plus `src/cli/`, `test/`, `test/cli/`, `test/integration/`, `test/db/` and each direct subfolder of `test/db/` — and fails on growth past a recorded baseline; its allowlist records only the three over-ceiling `test/db` concern folders baselined by #2340 (`auth`, `identity`, `shared`), and #1770 brought `scripts/checks` back under the ceiling. `test/fixtures/` and `prisma/migrations/` are exempt from this ceiling: the first holds captured or generated provider payloads, and the second is append-only migration history (#1829). The 20-entry ceiling in the paragraph above is measured by the same check, over every layer folder under `src/modules/` and each direct feature subfolder of one; since #1821 a module's `testing/` folder counts as a layer folder, so `auth/testing` and each concern subfolder it splits into hold 20 direct entries or fewer. The measured set is the whole ceiling — folders outside it are intentionally unbounded and surface only through the watchlist (ADR-0082 as amended, #1823).
- Root `ops/` is the single recorded exception to the scripts rule (#1826; conflict recorded in ADR-0082): it holds host-deployed configuration and operator commands (`nginx/`, `firewall/`, `monitoring/`, `logs/`, `host-jobs/`, `dast/`, `tunnel/`, `vault/`, `status.sh`). CD installs these by repo path and `check:changed` routes edits by those paths, so moving them would change the deployment contract without changing behavior. `scripts/ops/` keeps repo-local operator tooling: where concerns overlap, deployment-facing artifacts belong in `ops/` and repo-local scripts in `scripts/ops/`. The Vault provision and smoke commands live together under `ops/vault/`.
- Cross-module TypeScript APIs live under the owning module's `public/` facades unless they use an established seam: application ports, shared Fastify request primitives, Nest decorators, module composition roots, or Nest-exported providers. Consumers use the matching seam instead of other implementation paths.
- The identity-to-auth edge and the writing/speaking-to-gateway edges carry narrower, machine-checked rules (#1733): each may cross only through the module file, application ports, `public/` facades, Nest exports, and Nest decorators (no shared Fastify request primitive), and avatar holds no gateway import at all. `.dependency-cruiser.cjs` reports each as its own error beside the general cross-module rule. Inside Identity, `no-identity-cross-feature-internal-import` (#1528) enforces the same shape between features: a feature's production code may import its own files freely, another feature only through its `public/` facade, an application `*.port.ts`, or `identity/shared/`; the Identity root composition file and `identity/public/` sit outside the feature rule, as do specs and `identity/testing/` sources.
- A controller validates a request body with `parseRequestBody` from `src/common/http`, never `Value.Check` or `Value.Parse` directly. The schema's `default` values apply because that helper parses, and checking before parsing is what rejects a body whose field has the wrong type. `bun run arch-check` enforces it; a call that is not body validation keeps only by marking its own line with `arch-check: <reason>`.
- `domain` has no framework, transport, environment, database, cache, or downstream imports.
- `src/common` contains only genuinely cross-cutting primitives. `src/catalog` owns operation metadata; `src/contracts` owns boundary schemas; `src/downstream` owns pure mappers and dispatch seams.
- Keep constants and configuration beside the application use case or layer that owns them; group related values by policy, and extract them only when independently reused. Avoid generic `constants` files and never move business policy into `src/common` or `domain`.
- Organization identity is explicit in `RequestContext` and application inputs. Do not recover tenant identity from a repository-global variable.
- Controllers validate and orchestrate; they do not call Postgres, Redis, or downstream HTTP clients directly.
- Docstring coverage is not a repo standard (#1843): exported names, types, and ports carry no coverage obligation, and `.coderabbit.yaml` sets the retired CodeRabbit docstring check to `off`. Write comments where the code cannot show the why (invariants, surprises, external constraints); do not add coverage-driven restatements.

### Working files

When a task generates throwaway files that must not be committed — issue-body scratch, captured diffs, log dumps, one-shot helper scripts — write them under `temp/` at the repository root, not beside source, not under `src/`, `scripts/`, `test/`, or `docs/`, and not in a shell home or an out-of-repo cache. Create `temp/` on demand; the folder is not committed and carries no sentinel. Delete every file you wrote there, and remove `temp/` itself if it becomes empty, before reporting the task complete. `temp/` is gitignored and never an input to build, test, or deploy.

### Runtime configuration

Before changing `src/config`, an environment file, a Vault-held secret, or the SeaweedFS client, read `docs/agents/runtime-configuration.md`.

### Security and reliability

- Never log API keys, signed user assertions, internal JWTs, essay text, raw request bodies, or raw downstream responses.
- API-key hashes, identity configuration, usage, and idempotency records are durable control-plane data; Redis is only cache/counter/protection state.
- Downstream adapters are pure. Dispatcher/HTTP infrastructure owns hosts, timeouts, cancellation, internal tokens, and error translation.
- Never invent a downstream response shape. Map only from a captured fixture; if none exists, stop at the contract boundary and surface the blocker rather than guessing. The Writing grading contract is resolved and its fixtures live in `test/fixtures/ai-writing/`, so this rule now applies to the next service, not to Writing. `test/provider-contract-drift.spec.ts` compares the Speaking schema with the contract the provider publishes (`docs/contracts/ai-services/ai-speaking-grading-v1.md`, section 9).

### Deployed state

Before checking what is live in production, changing nginx, or assessing host access, read `docs/agents/production-host.md`.

Treat implementation and release as separate authorizations. VPS credentials do not authorize pushing, enabling deployment gates, or triggering production deployment; do those only when the user explicitly requests them.

### Review

A reviewer reads `AGENTS.md`, the `.claude/rules/` files whose `paths` match the diff, and the ADRs the diff touches. The mechanical gates have run by then, so review judgement calls the checks cannot make.

### Required verification

Before handoff run `bun run check:changed` until it passes on the final state; while iterating, prefer a focused spec, `bun run type-check` and `bun run lint`. The command reads the changed files from git and runs the gates they can break (`bun lint` and `biome`, import style, file size, `arch-check`, `type-check`, the related specs, each changed `*.spec.ts` under Jest, and `prettier` for docs). Do not also run `bun run verify`: CI runs every gate it contains on the pull request, and `check-changed.spec.mjs` holds the two together. Run it only when `check:changed` cannot resolve the change, or to reproduce a CI failure. One broad unit run at a time is allowed per machine; a second one waits. `bun run test -- ./path/to/focused-file.spec.ts` runs one spec. A spec under `test/db/` runs only through `bun run test:db -- <path>` or `bun run test:tenant-isolation -- <path>`: the default and Jest unit configs both exclude it, and the lane needs Postgres and Redis up (`docs/agents/verification.md`).

`bun run build` is a pure SWC transform; type ownership lives in `type-check` (via `bun run verify`).

`bun run verify:summary` runs the same loop and prints only the result, the first failing step, and the path of a log file of its own; use it when the output is read into context.

Before running `bun run coverage:unit`, and whenever a run dies with a worker or heap error, read `docs/agents/verification.md` for the Jest coverage lane's memory budget. Low free RAM alone is not a reason to defer verification or ask for confirmation: Jest's automatic worker cap uses one worker below 4 GiB free and two otherwise, unless explicitly overridden.

A worker or heap death is not a test result. Read the error line, then re-run the named suite alone: a suite that passes alone did not fail, and the rest of that run is not evidence about the change. Do not reach green by skipping a suite, lowering a `coverageThreshold`, or editing an assertion — record what was observed and why the run is inconclusive.
