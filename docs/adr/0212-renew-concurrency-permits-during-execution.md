# ADR-0212: Renew concurrency permits during graded execution

- Status: Accepted; amended by [ADR-0274](0274-bound-ambiguous-concurrency-lease-cleanup.md) for bounded cleanup
- Approval: User approved the recommended options for Q1–Q5 in the local #423 design discussion.
- Related issue: [#423](https://github.com/AiHub-Ecosystem/aihub-be/issues/423)
- Amends: [ADR-0211](0211-concurrency-permit-ownership.md) for permit lifetime
- Amends: [ADR-0147](0147-graded-pipeline-engine-owns-execution-lifecycle.md) for reclaim when a completion signal is missing

A Concurrency permit counts against the applicable limits from acquisition to
settlement. This includes preparation, Writing completion after the AIHUB
response deadline, and the Speaking worker's preparation and settlement around
dispatch. The graded pipeline and the Speaking worker continue to own
settlement and release for their respective executions.

Renew a held permit periodically while its lifecycle is active. At the design
baseline, the stale window is 310 seconds. A Writing execution can use nearly
125 seconds before starting its 250-second background work budget, with
settlement following that work. The Writing response deadline bounds the
preparation and claim interval for work that starts. The Speaking worker starts its dispatch deadline
after preparing the audio and has no single deadline that bounds preparation,
dispatch, and settlement together.

A longer static window would delay recovery after a worker dies. It would also
leave the previous release free to prune a new permit using its shorter window
on the shared sorted sets. Renewal can keep the existing age scores fresh for
both releases while leaving an abandoned permit eligible for bounded reclaim.

Schedule the first renewal 30 seconds after acquire confirmation and the next
30 seconds after each command settles. Redis supplies the score timestamp.
Keep the 310-second reclaim window,
measured from the last successful Redis acquire or renewal write. A single
Redis operation verifies the current owner token and checks that the member is
still present and younger than the reclaim window in every applicable set.
It then refreshes the member scores, set TTLs, and owner TTL together. A
missing, expired, or superseded hold cannot be renewed. Renewal never acquires
a slot or changes its owner.

The limiter starts renewal only after a confirmed acquire, keeps it running
while the execution is active during normal drain, and stops it when release
starts or ownership is lost. At most one renewal is pending per lease. If a
Redis command fails or its reply is lost, retry on the next interval while
the lease is active. Use limiter telemetry for failed renewals and unexpected
permit loss. An execution that loses its permit continues through its normal
completion and metering path. Its release remains owner-checked and keeps the
existing cleanup behavior if Redis is unavailable.

New acquisitions still fail closed while Redis is unavailable. If Redis
recovers after a permit has expired, another execution can take that slot even
if the original execution is still finishing. A process that stops renewing
leaves its permit eligible for reclaim after the window. An execution that is
stuck or misses its completion callback still occupies a slot while the process
keeps renewing. Renewal uses
the existing shared counters and a timer tied to each held lease. A previous
release counts renewed members using their refreshed scores. Permits acquired
by the previous release retain its lifetime behavior until those workers drain.
If an older release applies a shorter window, its cutoff also applies to new
permits during a long enough renewal gap.

Implementation evidence must exercise the real Redis scripts with controlled
time. Include preparation before the Writing background budget, attempts to
acquire at capacity after the historical 135-second window, near the
250-second work deadline, and beyond 310 seconds from the initial acquire.
Exercise the same lifetime across the Speaking worker's preparation and
settlement. Verify both Sandbox sets, pruning by the previous release,
owner changes during renewal, release races, recovery from a transient Redis
failure, and reclaim at the inclusive expiry boundary without resurrection.
Two attempts at the 30-second interval, each allowing the 400 ms Redis command
timeout, fit within the historical 135-second window and the current
310-second window. The timer starts at acquire, before input preparation or
an idempotency claim, and keeps running for the full execution budget and
settlement. Keep the existing abandoned-permit and release-recovery
regressions for #929 and #855.
