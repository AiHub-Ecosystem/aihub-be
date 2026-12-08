# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root, or
- **`CONTEXT-MAP.md`** at the repo root if it exists: it points at one `CONTEXT.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo (most repos):

```
/
├── CONTEXT.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

Multi-context repo (presence of `CONTEXT-MAP.md` at the root):

```
/
├── CONTEXT-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── CONTEXT.md
    │   └── docs/adr/                  ← context-specific decisions
    └── billing/
        ├── CONTEXT.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Check what an ADR says about the world

An ADR's statements about an external system (a host, a bucket, a vendor's behaviour) are claims as of its date, and nothing re-checks them. Before a spec or another ADR builds on one, check the system itself, or record the claim as unverified. ADR-0060 said a public bucket needs a change to the host's `s3.json`; it does not, and three later documents had repeated it.

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (Postgres-backed idempotency without distributed
> locks), but worth reopening because…_

## Release compatibility

Classify customer-facing API changes with the Compatibility promise in
`docs/integration-guide.md`; ADR-0127 defines versioning and release rules.
Keep those two sources aligned instead of maintaining another breaking-change
list. The pull request CI gate compares every supported OpenAPI major and its
changelog entry. Follow the rollback rule in `docs/operations/deploy-vps.md`
before documenting a new optional request field for customer use.

Expand-only migrations preserve the schema shape across adjacent releases; they do not make new persisted values, runtime configuration, or Vault template keys compatible with N-1.

Rollback runs N-1 against N's migrated database. A constraint added or tightened
in N must accept every value that N-1 can write. `NOT VALID` does not defer
checks for new writes: PostgreSQL enforces the constraint as soon as it is
added. If a stricter rule cannot accept N-1 writes, ship a preceding release
that stops those writes and verify it is deployed, or postpone enforcing the
stricter rule until the N-1 rollback window has closed. Keep the intermediate
constraint permissive through that window; do not use a down-migration during
rollback. Any accepted exception must name the exact constraint and rejected
write in an ADR, and the release compatibility result must report it instead
of claiming universal N-1 write compatibility.

- Ship a new persisted enum/value in two releases. Release N-1 first learns to read or safely skip the value without writing it; a later release starts writing it only after that reader is deployed. A reader skips and reports a value or kind it does not know and leaves the row unchanged; it ignores a payload member it does not know and still refuses a known member of the wrong type ([ADR-0128](../adr/0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md)). A stored idempotency response body (`idempotency_records.response_body`, kept 24 hours) is such a payload: a change that adds a response field states how the previous release replays a body carrying it. The previous release ignores the field; a value it does not know in a closed enum stays refused, because dispatching again would grade and bill twice.
- Add environment variables and Vault template keys without renaming or removing existing keys in the same release. Remove an old key only in a later release after no deployed image reads it. Where a strict Vault bundle reader rejects an added key, follow the coordinated cutover and rollback sequence in `docs/operations/deploy-vps.md` and the applicable ADR.
- Change the User Access token's claims in two releases, as a stored enum value is. A token moves between releases in both directions during a blue-green cutover and after a rollback, and it lives up to 15 minutes. The verifier ignores a claim it does not know and still refuses a token that lacks a required claim or types one wrongly, so release N-1 accepts a token carrying the next claim. Teach the verifier the new claim in one release; start issuing it in a later one. Remove a claim in reverse: stop requiring it, then stop issuing it.
- For every PR that changes persisted values or runtime configuration, name the old-reader behavior and the release that starts writing/removing the value or key. Keep unknown-value telemetry bounded and free of payloads or secret values.

## Finding Customer Web AIHUB consumers

Start at AIHUB's `src/catalog/operations/operation-catalog.ts` and `src/contracts/` to identify the public operation and its generated OpenAPI response. Follow its controller under `src/modules/**/presentation/` to the runtime route. In the Customer Web checkout, search callers and the E2E mock from its repository root; do not keep an endpoint/file inventory here:

```sh
rg -n '"/v1/|`/v1/|/v1/' app/api lib app/demo
rg -n 'pathname === "/v1/|pathname\.match|/v1/' tests/e2e/mock-aihub-server.mjs
```

The BFF routes live under `app/api/**/route.ts`, shared callers under `lib/`, browser demos under `app/demo/`, and mock responses under `tests/e2e/mock-aihub-server.mjs`. The mock's HTTP response boundary checks every represented AIHUB route against the pinned OpenAPI contract.

When an AIHUB response change needs Customer Web work, link its issue or pull request in the AIHUB pull request summary. Keep independently deployed releases compatible in both directions: add new response fields or error codes first, deploy consumers that understand them, then remove deprecated behavior in a later release. A linked Customer Web pull request is checked alongside `dev`; it does not replace the deployed `dev` baseline.
