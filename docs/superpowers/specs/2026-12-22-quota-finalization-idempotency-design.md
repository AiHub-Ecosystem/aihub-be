# Design: Idempotent quota projection at finalization (#918)

## Context

`MeteringService.finalize` increments the Redis monthly quota counter before
inserting the durable usage row. A repeated finalization reaches the increment
again even when `usage_records` rejects the duplicate row (`ON CONFLICT (request_id)
DO NOTHING`), so the counter runs ahead of durable usage (#918, evidence
`a5385f7b`). A failed or lost-acknowledgement insert can leave an increment with
no row behind it.

ADR-0018 keeps PostgreSQL usage as the source of truth and Redis as a heuristic
admission gate; ADR-0257 already declares bounded, observable reconciliation the
healing path for a counter that is behind or ahead. The 5-minute in-app scrubber
and nightly `quota:reconcile` run are that path. No distributed transaction is
introduced.

This design owns the remaining gap: repeated/failed finalization must not
silently accumulate extra quota effects. It does not change business quota
terms, route code, replay handling, or the public API. When the spend set is
full, finalization marks the durable usage `quota_unverified`; reconciliation
remains responsible for the heuristic counter.

## Goals

- Below the spend-set limit, one billable, quota-tracked request produces
  exactly one counter increment, however many times finalization is invoked
  with the same `requestId`.
- A failed usage insert does not leave an unmatched increment.
- A finalization racing a missing-counter rebuild leaves the counter equal to
  durable usage plus that request.
- Existing reconciliation remains the bounded healing path for crash windows
  (write lands, acknowledgement lost; process dies between the two writes).

## Non-goals

- The concurrent reconciliation overwrite race (#594) and durable usage
  recovery (#510) stay owned by their issues.
- No extra guard on `billBackgroundCompletion.completed()` (#945): exactly-once
  billing of a background completion still rests on the idempotency seam.
- No new dependency, table, public field, or error contract.
- No attempt to make Postgres and Redis atomic.

## Design

### Application port

`QuotaCounterRequest` gains `requestId`. `QuotaCounterPort.increment` returns
`'counted' | 'already'` instead of `void`. A narrow `release(request)` method
undoes an increment this process actually caused when the usage write failed.
Both carry the same organization, month (`occurredAt`) and request identity.

### Redis adapter

One set key per organization and UTC month:
`aihub:v1:quota-spent:<organizationId>:<YYYY-MM>`, TTL `QUOTA_TTL_SECONDS`
(40 days, the same lifetime as the counter). Members are the lowercase SHA-256
hex digest of `requestId`, so an arbitrary request identifier cannot shape the
Redis key or set member. This follows the digest-keyed replay cache pattern
already used for DPoP proofs.

`increment` is one Lua script: return `0` for an existing digest, return `-2`
when the set already has 16,384 members, or add a new digest and `INCR` the
counter key only when that key exists. The cap check and claim are atomic.
When the counter key is missing, the adapter calls the existing
`QuotaCounterSeedPort.seed` after claiming the member, then retries the atomic
increment once. If the seed fails or the counter is still missing, the increment
throws and the member stays claimed so a retry cannot silently add a second
unit. At capacity, it throws without adding a member; `MeteringService` stores
the successful usage as `quota_unverified`. The
`aihub_quota_spend_idempotency_capacity_reached_total` counter exposes this
bounded degraded path without request or Organization labels. Existing members
remain in place so retries stay idempotent; new claims stay refused until the
set's 40-day TTL expires. A new month uses a separate set.
If Redis itself is unavailable, no member is claimed at all; the record is
marked `quota_unverified` and a later retry may claim and count it once.

`release` is one Lua script: `SREM` the digest; when it was present, `DECR` the
counter key only when it exists. It never drives the counter below zero.

The narrow client interface (`RedisMeteringClient.eval`) already supports
multiple keys and arguments; no client change is needed.

### Finalizer

`MeteringService.finalize` keeps the current increment-before-insert order, so
the status callback and the persisted `quota_unverified` status do not change:

1. Build the usage record as today.
2. For a quota-tracked billable record, increment and remember whether this
   call returned `'counted'`. An increment failure keeps the existing catch:
   mark the record `quota_unverified` and proceed. A claim that was made before
   the failure stays; a Redis outage made no claim.
3. Announce the final status, then write the usage row with the existing
   bounded write.
4. If the write outcome is `'failed'` and this call returned `'counted'`, call
   `release`. A `'timeout'` is not released: the row may have landed, and the
   scrubber reconciles either direction.

A repeat with the same `requestId` gets `'already'` and never increments or
releases, whether the row is new, duplicate, or was recovered by ADR-0257's
sweep.

## Failure matrix

| Event                                     | Result                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Repeat finalize, durable row present      | `'already'`, no increment, one durable row                                                                             |
| Usage insert fails after increment        | `release` removes member and unit; retry counts once                                                                   |
| Usage insert times out after increment    | No release; 5-minute scrubber heals either direction                                                                   |
| Redis unavailable at increment            | Status `quota_unverified`, no claim; retry may count once                                                              |
| Counter missing and seed fails            | Status `quota_unverified`, member claimed; retry cannot double count                                                   |
| Spend set reaches 16,384 members          | Status `quota_unverified`, no new claim; usage reconciliation repairs the counter, and new claims wait for the set TTL |
| Counter key missing, seed races finalize  | Claim, seed from durable usage, increment; counter = durable + 1                                                       |
| Process dies between increment and insert | No release; scrubber heals from durable usage within five minutes                                                      |
| `release` fails                           | Counter ahead, observable as `drift_corrected`; scrubber heals                                                         |

## Testing

- `redis-quota-counter.spec.ts`: second increment with the same `requestId`
  returns `'already'` and issues no `INCR`; missing counter seeds then
  increments; `release` decrements only a member this call claimed; a failed
  seed leaves the member claimed; a saturated set rejects distinct IDs,
  accepts retries for claimed IDs, and remains bounded after durable recovery.
- `metering.service.spec.ts`: repeated finalize with one `requestId` produces
  one increment; a failed usage write calls `release`; a timed-out write does
  not; `quota_unverified` and status callbacks keep their current values.
- A focused interleave spec pauses the seeder between its durable read and its
  Redis write, finalizes another request meanwhile, and asserts the counter
  equals durable usage plus one and the next hard-stop admission is refused at
  the cap.
- `bun run check:changed` after each edit batch and `bun run verify` once before
  handoff; database/Redis lane where applicable, Jest with one worker.

## Documentation

- `docs/business-invariants.md` I-9: quota projection ordering no longer an
  open gap; keep evidence-incomplete wording for the parts #1979 owns.
- `docs/adr/0257-recover-unmetered-results-from-evidence-stored-with-the-result.md`:
  replace "double `INCR` remains #918" with the idempotent spend-set decision
  and keep the no-exactly-once-across-stores statement.
- `docs/operations/quota-reconciliation.md`: state that the spend set is
  protection state, expires with the counter, and does not replace
  reconciliation.
- No ADR-0018 policy amendment: replay, `quota_unverified` and the heuristic
  gate are unchanged.

## Risks

- A spend set holds at most 16,384 members for an Organization and month. Once
  full, it refuses new claims until its 40-day TTL expires; the affected usage
  remains durable and marked `quota_unverified`, and reconciliation repairs the
  counter. Existing sets already over the cap are not truncated because
  dropping their claims could double-count retries; they receive no new members
  and drain by TTL.
- A counter overcount can still exist for up to one scrubber interval after a
  failed `release`. Existing `drift_corrected` warning makes it observable; the
  durable bill never uses the counter.
- The spend set is not portable across the 40-day counter TTL boundary; a key
  recreated after full expiry has no spend history, which is consistent with
  the counter's own loss policy.
