# ADR-0239: Defer the State pattern for upload-session publication

- Status: Accepted — both candidates deferred pending a third completion path
- Date: 2026-12-07
- Related issue: [#2329](https://github.com/AiHub-Ecosystem/aihub-be/issues/2329)
- Related: [ADR-0196](0196-one-upload-session-core-serves-avatar-speaking-and-writing.md), [ADR-0197](0197-avatar-upload-sessions-join-the-shared-core.md), [ADR-0198](0198-speaking-audio-publication-and-cleanup-coordinate-through-postgres.md), [#1968](https://github.com/AiHub-Ecosystem/aihub-be/issues/1968)

## Context

The shared upload-session core (ADR-0196) owns orchestration behind
`UploadSessionServicePort`; each feature injects its `UploadSessionPolicy` and
keeps its own repository, storage adapter, and transaction strategy. Writing
chart completion is the comparison case. Its lifecycle today:

| Step                  | Guard / decision                                                                        | Durable effect                                                    | Owner                                              |
| --------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------- |
| Lookup                | Asset already published returns it (replay); missing or expired intent is not found     | None                                                              | Repository `findUpload`                            |
| Inspect staged object | Missing object after a raced publish returns the asset, else not found                  | None                                                              | Storage port                                       |
| Verify bytes          | Feature verifier; refusal rejects the intent                                            | `rejected`, staged object deleted for sweep                       | Verification port, repository `rejectIntent`       |
| Reserve publication   | Rate window; live reservation of another publisher waits or refuses                     | Intent `open` to `publishing` with lease and reservation identity | Repository `beginPublication` (conditional update) |
| Publish object        | Abort signal; storage failure releases the reservation                                  | Immutable published object                                        | Storage port                                       |
| Finalize              | Reservation identity still current, else release and fail                               | Published asset row; intent consumed                              | Repository `markPublished` (conditional update)    |
| Revocation fence      | Revoked between reserve and finalize deletes the published object and answers not found | Published object removed                                          | Repository verdict, storage delete                 |
| Cleanup               | Staging object deleted after finalize; failures left to the sweep                       | None durable                                                      | Storage port, sweep                                |

Session statuses are `open`, `publishing`, `rejected` on the intent and
`published`, `deleted` on the published asset (Writing's `deleted` is the
adapter-facing alias recorded in ADR-0196). The guarantees that matter under
concurrency all live in conditional database updates: the reservation and
lease check in `beginPublication` (Writing's 30-second publishing lease),
fencing by reservation identity in `markPublished` and `releasePublication`,
and the rate window counted inside the same transaction. Speaking instead
holds a row lock across verification (ADR-0198) and claims sweep candidates
with `FOR UPDATE SKIP LOCKED`; Avatar does its image work before its user lock
(ADR-0197). None of these guarantees is a
request-flow property; each is a repository property.

## Evaluation

Two throwaway candidates were exercised against fake ports mirroring Writing's
semantics — a transition table keyed by persisted status, and State objects
behind a session dispatcher — over the same eight scenarios: successful
publication, replay of the recorded asset without republishing, overlapping
completions converging on one published object, an expired reservation being
superseded while the stale holder cannot finalize, storage publication
failure releasing back to `open`, finalization failure releasing the
reservation, a revocation racing completion deleting the published object,
and verification refusal rejecting before any reservation. Both candidates
passed all eight, reaching exactly the same port operations as today.

The current design's matching evidence is green at evaluation time:
`upload-session.service.spec.ts` and `writing-chart-upload.service.spec.ts`
pass, and the database-lane fence, quota, and sweep specs under `test/db/writing/`
carry the Postgres concurrency evidence (not re-run for this evaluation; they
need the database lane). Prototype results should be read as flow-shape
evidence only: against in-memory fakes, neither candidate can demonstrate the
conditional-update guarantees, because those live in the repositories both
candidates call unchanged.

On readability the candidates do not beat the incumbent. Completion is one
linear sequence with two real decision points (the lookup verdict and the
`beginPublication` result); the table and the state classes re-express that
sequence as dispatch, moving the steps apart without removing any branch.
State objects additionally need per-dispatch captured state across the
verify/reserve/publish steps, and the three features' persisted vocabularies
and lock timings (lease, row lock, pre-lock image work) would leak into
shared state classes or force per-feature state sets. The policy port already
isolates the variation that actually differs per feature.

## Decision

Defer both candidates. Keep the linear `complete()` orchestration in the
shared core over the existing ports. Neither a transition table nor State
objects remove branching today; they relocate it, and the durable guarantees
stay in the repositories either way.

Revisit when completion gains a third distinct path — for example a feature
whose completion branches on session state beyond asset/intent/missing, or an
asynchronous verification step (rejected for this core by ADR-0196, so that
would itself need a new decision first). If adopted, the smallest slice is a
transition table inside `UploadSessionService` only: keep ports, policies, and
repositories unchanged, port the eight prototype scenarios as a unit spec
next to `upload-session.service.spec.ts`, and re-run the database-lane fence,
quota, and sweep specs as the concurrency verification.

## Consequences

The core's completion flow stays one readable sequence whose durable steps are
conditional repository calls. The accepted cost is that a future stateful
variation will first appear as another branch in `complete()`; the trigger
above is the signal to extract dispatch instead.
