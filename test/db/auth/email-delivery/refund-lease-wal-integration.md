# Refund recovery, lease fencing, and WAL admission (#2352)

Integration evidence for refund recovery composing with lease renewal and
WAL admission, run against the real Email Delivery consumer, scheduler,
poller, PostgreSQL logical slot, and Redis rate limiter. The executable
evidence is `refund-lease-wal-integration.spec.ts`; this note records the
assumptions and results it does and does not prove.

## Assumptions

- #1348 is merged (PR #2335, ADR-0241): reservation renews the lease under a
  20-second floor, the handoff check requires 15 seconds of remaining
  protection, and an insufficiently protected reservation is refunded with a
  60-second deferral. The default ten-request batch keeps its 105-second
  renewal budget.
- #2220 merged upstream (PR #2350, 2026-12-07) but is absent from this
  suite's pinned baseline (`994c16ead`): connection-owned checkpoint
  rebuild after a reconciliation read failure and safe-acknowledgement
  fencing of old continuations therefore remain unverified here. This
  regression does not claim the #2220 guarantee.
- The crash boundary is the accepted pre-refund-commit one (#2343): death
  before the refund commits can leave a reservation spent and produce
  `outcome_unknown` recovery. Capacity charges (Redis rate slot, daily
  budget) are never returned by a refund.
- A dead process cannot issue a call, so the connected case replays the
  crashed worker's own continuation: after the refund commits but its
  acknowledgement is lost, a replacement owner claims and reserves, and the
  stale refund reconciliation and stale settlement are then fenced by the
  newer reservation.
- Assumption: the #1348 lease guarantee holds only once every dispatcher
  runs the fixed code. This regression does not exercise a mixed-version
  rollout.

## Results on current source

- Ownership ordering: the takeover-first case is genuine row-lock
  contention — takeover commits while the stale owner's reservation is
  blocked, and the stale owner then cannot reserve, refund, or settle the
  replacement reservation. The renewal-first case is sequential: the
  renewal commits first, then a later claim is excluded by the durable
  renewed lease while an otherwise eligible control row is claimed, and the
  matching owner may still settle a late known outcome while the row is
  queued. The renewal floor is exercised through the poller with a
  one-request batch against an expired lease, so the durable expiry is the
  production calculation, not a test-supplied value.
- Insufficient remaining protection: no provider call starts, the attempt
  is refunded, the retry deadline is 60 seconds past the fresh decision,
  and both capacity charges stay consumed — the real Redis limiter still
  rejects the next reservation and the daily budget stays at one.
- The real slot's confirmed flush stays at its pre-emit position during a
  bounded observation while the request is retryable, then advances after
  a consumer restart on the same slot and settlement. This does not
  distinguish WAL admission from startup discovery or prove a
  commit-specific checkpoint obligation.
- Startup rediscovery is only bounded: no provider handoff occurs within a
  fixed observation window after the consumer starts, and the consumer
  exposes no public reconciliation-complete signal, so the window does not
  prove startup discovery happened. Rediscovery is proven only after the
  retry deadline, when the consumer settles the request.
- Pre-commit death leaves the reservation spent with the dead worker's attempt
  timestamp at the injected task time and its lease expiry at the default
  batch horizon; the production claim predicate refuses a retry of that
  exhausted row. Consumer recovery terminalizes it once as
  `outcome_unknown` with no second refund and no returned charges, and a
  later retry pass neither hands off nor terminalizes again.
- A lost refund acknowledgement followed by a newer reservation: the
  replacement owner keeps its claim and reservation, the crashed worker's
  stale refund reconciliation is a successful no-op, and its stale
  settlement is rejected, leaving the durable row equal to the replacement
  reservation.
- Terminal-row replay: an unacknowledged terminal message replayed from the
  safe flush boundary is seen by a fresh `EmailOutboxWalConsumer` started after
  the emit, without a second provider handoff.
- Cleanup failure coverage verifies that independent teardown steps still run
  and that a later failure does not replace the first cleanup failure. The
  seeding helpers also attempt fixture close and child kill before rethrowing
  their setup error; no existing seam can inject a setup failure before that
  cleanup, so this path has no dedicated regression.
- Lifecycle shutdown during a pending read admits nothing new, acknowledges
  nothing new, and leaves durable state unchanged when the late result
  resolves.
- Pending by #2220: reconnect during partial WAL admission. The titled
  pending case asserts only terminal-state preservation across consumer
  restart; it does not claim checkpoint rebuild, old-continuation fencing,
  or a fresh post-reconnect dispatch observation.

## Verification

CI evidence is unavailable for this unpushed worktree; every result below is
from the local database lane.

Baseline: `origin/main` at `994c16ead`, which includes merged #1348
(PR #2335). #2220 (PR #2350) merged upstream on 2026-12-07 but is not in
this pinned baseline; its checkpoint-rebuild evidence is unverified here.

Run from the repository root with the database lane services up
(`docker compose up -d --wait postgres redis`, or the documented
throwaway-container equivalent in `docs/agents/verification.md`):

```powershell
$env:GOMAXPROCS = '2'
$env:GOMEMLIMIT = '512MiB'
$env:DB_LANE_ADMIN_URL = 'postgres://postgres:postgres@127.0.0.1:5451/postgres'
$env:SANDBOX_TEST_REDIS_URL = 'redis://127.0.0.1:6379/14'
bun run test:db -- test/db/auth/email-delivery/refund-lease-wal-integration.spec.ts test/db/auth/email-delivery/refund-startup-recovery.spec.ts
bun run test:db -- test/db/auth/email-delivery/refund-process-kill.spec.ts test/db/auth/email-delivery/refund-capacity-accounting.spec.ts test/db/auth/email-delivery/email-outbox-wal-consumer.spec.ts test/db/auth/email-delivery/email-outbox-poller.spec.ts test/db/auth/email-delivery/email-outbox-claim-contract.spec.ts test/db/auth/email-delivery/email-outbox-lease.spec.ts test/db/auth/email-delivery/email-delivery-request.spec.ts
bun run check:changed
bun run verify:summary
```

Last focused run on this baseline (2026-12-08), against the dedicated marked
PostgreSQL 16 logical-WAL container and marked Redis database 14:

- Focused suites: 12 tests passed across 2 suites (exit 0).
  `refund-lease-wal-integration.spec.ts` runs 11 tests: 9 integration
  scenarios, 1 cleanup-failure check, and 1 fake-timer slot-release timeout
  regression. One of the 9 is the titled pending
  #2220 case, which executes and asserts only the current-source floor; no
  test is skipped or marked `todo`.
- `refund-startup-recovery.spec.ts` — 1 passed, migrated to the shared
  `discoveryHarness` fixture.
- Neighboring suites (process kill, capacity accounting, WAL consumer,
  poller, claim contract, lease, request): 131 tests passed across 7
  suites (exit 0) in round 9; not rerun for the round-10 wait guards.
- Round-10 `bun run check:changed` — PASS (exit 0): 4560 passed, 5 skipped,
  0 failed across 415 files, with `type-check` exit 0.
- Round-10 `bun run verify:summary` — PASS (exit 0). The first round-10
  attempt failed inside `check-architecture.spec.ts`; that spec then passed
  alone (162/162) and the rerun passed, so the failure did not reproduce.
  A round-9 attempt had also stopped on host file-read `UNKNOWN` errors in
  unrelated files (`biome.json`, then three ADRs); those files read normally
  on retry.
- Round-11 `bun run check:changed` — PASS (exit 0): 4936 passed, 5 skipped,
  0 failed across 452 files, with `type-check` exit 0; the trailing report
  edit was validated with `prettier --check`.
- Round-11 `bun run verify:summary` — PASS (exit 0) after stopping a wedged
  Docker engine that had exhausted host memory.
- The round-11 focused DB rerun is unverified: the Docker engine stopped
  responding (`docker ps` hung and the engine did not restart), so only the
  round-10 focused result (12 tests) predates the round-11 wording and
  pre-commit lease/timestamp assertion edits.
- Round-12 `bun run check:changed` — PASS (exit 0): 4944 passed, 5 skipped,
  0 failed across 453 files, with `type-check` exit 0.
- Round-12 `bun run verify:summary` — PASS (exit 0) on the final bytes. An
  earlier run had one unrelated flaky speaking expectation and a transient
  Git process error; both affected suites passed independently, and the clean
  rerun passed.
- The focused DB suite remains unverified after the round-12 assertions:
  Docker did not respond to `docker ps` or restart within the documented wait.
- Round-10 focused verification initially encountered child exits before
  refund barriers, including explicit V8 allocation failures. After the
  host restart restored commit capacity, both focused suites passed on the
  final bytes; silent child exits are not diagnosed as proven memory faults.

## Remaining blocker

#2220: reconnect during partial WAL admission — connection-owned checkpoint
rebuild from the confirmed flush position, fencing of old continuations
against replacement checkpoints and the safe acknowledgement position, and
survival of pending/active dispatch work and retry timers across a real
reconnect. PR #2350 merged upstream after this baseline was pinned; this
suite does not contain that code, so the acceptance path remains
unverified here and is recorded as a titled pending case asserting only
terminal-state preservation across consumer restart (the pre-reconnect
terminal row is unchanged and the provider key is never handed off);
fresh post-reconnect dispatch observation is not claimed.
