# ADR-0153: WAL-triggered email delivery

- Status: Accepted; amends [ADR-0074](0074-transactional-email-outbox.md); WAL acknowledgement, scheduling bound and handoff signal amended for [#2005](https://github.com/AiHub-Ecosystem/aihub-be/issues/2005); password-reset admission amended for [#2150](https://github.com/AiHub-Ecosystem/aihub-be/issues/2150); admission-read recovery accepted for [#2220](https://github.com/AiHub-Ecosystem/aihub-be/issues/2220); keepalive implemented for [#2171](https://github.com/AiHub-Ecosystem/aihub-be/issues/2171); restored outbox recovery amended by [ADR-0264](0264-a-restored-email-outbox-is-resolved-before-dispatch-resumes.md)
- Date: 2026-11-06
- Related issue: [#1630](https://github.com/AiHub-Ecosystem/aihub-be/issues/1630)

## Context

The email delivery request is already committed in the same transaction as its
account, credential, or invitation mutation. Periodic claims of every queued
request add repeated table work. The evaluation in
[`zero-table-outbox-evaluation.md`](../operations/zero-table-outbox-evaluation.md)
recommended retaining that scan until its generic performance triggers were
measured. Issue #1630 explicitly authorizes a WAL dispatch path for this email
outbox; it does not introduce a generic event bus or change other outboxes.

## Decision

The email request writer emits a transactional `pg_logical_emit_message` with
the request ID in the same PostgreSQL transaction as the durable row. The
payload contains no address, token, ciphertext, or message body. A single
logical replication slot consumes these messages through PostgreSQL's
`pgoutput` plugin. Requests are claimed only from the IDs in a committed WAL
batch. The existing claim query still applies priority and fairness within
that batch, and the poller preserves bounded retries, stable provider
idempotency, credential checks, cancellation, pacing, the shared budget, and
terminal reporting.

The slot acknowledges a commit only after every referenced request has reached
a durable terminal state. A retry leaves its commit unacknowledged. The
consumer continues to process later commits, but advances the slot only across
the contiguous prefix whose outcomes are durable. On restart, PostgreSQL
replays unacknowledged messages. The stable request ID, lease, terminal row,
and provider idempotency key suppress duplicate sends while Resend retains the
key for 24 hours; an ambiguous outcome replayed after that window can duplicate
a send, as recorded in ADR-0122. A one-time queued-row
reconciliation after a replication connection starts covers requests that
predate a newly created or recovered slot. No periodic queued-row claim drives
delivery.

`email_delivery_requests` remains the source of status, attempt evidence,
operator investigation, and retry timing. The existing scheduled maintenance
still cancels stale credentials, fails exhausted attempts, reports terminal
failures, and maintains metrics; it does not claim queued requests for
dispatch.

## Operations

The logical consumer uses a dedicated direct PostgreSQL URL, never PgBouncer.
The database runs with `wal_level=logical`, a least-privilege `REPLICATION`
login, an empty publication used for message decoding, one named logical slot,
and a bounded `max_slot_wal_keep_size`. Alert when the health read fails, the
slot is inactive or invalid, or less than 256 MiB of the 1 GiB slot budget
remains. Slot loss is an
operator recovery: restore the publication and slot, then let startup
reconciliation dispatch durable queued rows before acknowledging new WAL.
Never advance or drop a slot to clear retained WAL without that reconciliation.

The email-outbox runbook documents setup, rollout, restart, and lost-slot
recovery. Logical WAL is part of PostgreSQL availability: if the consumer stops,
the slot retains WAL until it resumes or reaches the configured cap.

## Amendment for #2005

The claim no longer ranks only the IDs of one WAL batch. The consumer passes
every pending request ID to one claim, which applies the ADR-0117 kind priority,
FIFO within a tier, and invitation fair share before it takes the ten-request
batch. One batch runs at a time.

The pending ceiling stays at 500 requests. Routine kinds (invitations and
API-key notices) hold at most 450 of those positions; the other 50 are reserved
for password-reset, verification, and MFA or password-change notices, which can
also use any free routine position. Startup reconciliation admits the reserved
kinds before routine kinds, so a reconnect cannot fill the ceiling with routine
rows first.

[#2150](https://github.com/AiHub-Ecosystem/aihub-be/issues/2150) reserves the
final position for password reset in both live WAL admission and
reconciliation. A verification backlog can keep other work at the ceiling
while its retries wait for the daily budget to reopen. When a WAL message is
blocked on capacity or acknowledgement, reconciliation checks for password resets
first so a later commit can use the available position.

A WAL message whose kind this release does not know is skipped. Its row stays
queued and unattempted, and it does not count toward its commit. A commit is
acknowledged once every supported request in it has reached a durable terminal
state; a retryable supported request still holds it. Startup reconciliation
reads only kinds this release supports, so the release that adds a kind
discovers the preserved row when it starts (ADR-0128). Each skip increments
`aihub_email_outbox_unsupported_kind_total`, which has no labels; the
`email_outbox_unsupported_kind` warning carries only the kind and is emitted at
most once per kind per process.

Reconciliation admits only as many rows as there are free positions, and
resumes when a position frees. It ranks them by kind priority, then by
invitation fair share (invitations take turns by Organization and by inviter,
over the rows the consumer does not yet hold), then by `created_at` and `id`, so
one Organization's backlog cannot fill the routine positions ahead of
another's. The claim then applies ADR-0117's per-batch share to what is held.
The admission bound lives in the application layer
(`email-wal-admission.policy.ts`), the consumer only applies it. A routine WAL message that arrives while 450 routine requests are
pending waits for a routine position. While it waits, the consumer rechecks
queued reserved-kind rows and admits them into the reserved positions, so a
reset committed behind that message is still dispatched. Its commit is
acknowledged in WAL order, after the earlier commits.

Queue-to-first-handoff latency is recorded once per request, for the first
attempt the provider is known to have received: any provider response,
including a 429 or 5xx, confirms receipt. The sample measures from
`created_at` to the start of that attempt. A transport failure leaves receipt
unknown, so it adds no sample and the next confirmed attempt is measured
instead; that overstates latency, which errs toward alerting. The request row
records the confirmed time in `first_provider_handoff_at`, so a refunded
attempt that is retried later adds no second sample. The column exists only
for this deduplication: the attempt count cannot serve, because a refund
returns it to its earlier value.

## Admission-read recovery for #2220

Accepted design on 2026-12-07. This amendment records the agreed recovery,
connection ownership, and verification contract.

A failed reconciliation read during live admission keeps that admission
retryable in its current handler. A read failure alone does not force a
replication reconnect or abandon the remaining supported IDs in the commit.
Retries of that admission are sequential, using the existing five-second
delay, and continue while its owner remains active until the read succeeds.

Bounded recovery limits retained dispatch work, checkpoints, and query rate;
it does not impose an attempt limit that discards unfinished admission.
Preserve the 500-request pending ceiling, 450-request routine ceiling, final
password-reset position, and existing checkpoint ceiling. Admission read
failures do not consume provider attempts, create another Email Delivery
Request, or by themselves mark a request failed. Existing credential checks,
expiry, cancellation, and provider retry rules still apply.

Checkpoints and their request associations belong to one replication
connection. Discard that connection's bookkeeping when it ends, then rebuild
the unacknowledged commit dependencies through WAL replay and durable row
state. Start from the slot's confirmed flush position, never the latest
received position. Preserve consumer-owned pending dispatch IDs, active
dispatch work, and request retry timers across reconnect; reconnect does not
create another Email Delivery Request or change its provider idempotency key.

Connection-owned handlers, reconciliation reads, waits, and acknowledgement
work must check ownership before and after relevant asynchronous boundaries.
Once their connection ends or shutdown starts, they cannot admit more IDs or
mutate a replacement connection's checkpoints or safe acknowledgement
position. An acknowledgement already queued or in flight for an old connection
cannot remove a new checkpoint when it completes. Existing admitted dispatch
work follows the consumer's lifecycle and shutdown drain.

Admission read failure emits one safe log when the failure episode begins
and one when its read recovers, rather than a log on every five-second retry.
A stale connection's read result cannot report recovery for its replacement.
Use bounded event names and safe failure classification, without connection
strings, email content, or raw dependency error text. This issue adds no
metric or alert; existing queue-age and slot-health alerts remain applicable.

Implementation evidence must include a deterministic regression using the
real consumer and pinned replication library with controlled storage and
replication input, plus a focused PostgreSQL/WAL regression. Fail admission
in the middle of a commit with supported IDs still following it. Verify
automatic progress after the read recovers, a safe contiguous acknowledgement
prefix, reconnect and duplicate replay, stable provider idempotency keys,
and terminal-state checks. The database regression must observe the real
confirmed flush LSN; use a controlled sender rather than provider calls.

The regressions must cover these schedules:

| Schedule                                                                                                            | Required observation                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty startup, then 453 routine IDs in one live commit; fail a protected reconciliation read at admission of ID 451 | Restore the read and drain all supported IDs without a restart or unrelated reconnect, including IDs 452 and 453.                                                            |
| Repeated read failures while routine capacity is full and a later reset is queued                                   | Preserve pending bounds and the current commit, retry without a busy loop, and discover the reset when reads recover. Emit one failure and one recovery log for the episode. |
| An earlier commit remains unfinished while a later commit reaches a durable terminal state                          | Neither completion nor liveness feedback acknowledges past the unfinished commit.                                                                                            |
| Disconnect during partial admission; an old read or acknowledgement completes after the new connection starts       | Replay rebuilds dependencies and eventually advances the contiguous prefix; the late result cannot change the new connection's bookkeeping.                                  |
| Duplicate notifications and replay of already terminal requests                                                     | Check durable state, retain the stable provider idempotency key, and avoid another provider handoff for a terminal request.                                                  |
| Shutdown during an admission retry or a pending read                                                                | Stop connection-owned admission and feedback; do not schedule further retries or let late results mutate state. Preserve the existing dispatch drain.                        |

Keepalive during prolonged admission backpressure
([#2171](https://github.com/AiHub-Ecosystem/aihub-be/issues/2171)), standby
ownership and failover
([#1948](https://github.com/AiHub-Ecosystem/aihub-be/issues/1948)), and terminal
retention and confirmed absence
([#267](https://github.com/AiHub-Ecosystem/aihub-be/issues/267)) remain separate.
This amendment preserves the current treatment of missing rows and
unrecognised kinds. It does not enable latest-received-LSN acknowledgement
or introduce periodic queued-row dispatch scans.

## Keepalive during admission backpressure for #2171

The following choices and the consolidated shared understanding were
confirmed on 2026-12-08. No design questions remain open, and this amendment
records the accepted design now implemented by the WAL consumer.

Each replication connection owns an independent standby-status schedule,
started when its subscription starts. It runs even while startup
reconciliation or an asynchronous data handler is waiting. Preserve manual
acknowledgement and flow control. Liveness feedback repeats only the
connection's already-confirmed safe contiguous acknowledgement position;
receiving later WAL does not make that position safe. The dependency's
built-in periodic acknowledgement is unsuitable because it uses the received
LSN.

Before subscribing, seed the safe position from the slot's confirmed flush
LSN. A failed read, absent position, or invalid position prevents streaming
and heartbeat startup, reports a safe connection failure, and uses the
existing reconnect loop. Do not invent `0/00000000` as a fallback or use the
latest received position. A missing or lost slot still requires the existing
operator recovery; this change never creates, drops, or advances a slot to
bypass it.

Read the effective `wal_sender_timeout` on that replication connection before
starting the stream. For a positive timeout of at least three seconds, use
one third of that timeout, capped at ten seconds, as the standby-status
interval. This bounds scheduled heartbeat traffic to at most one per second.
If the server already has its timeout disabled (`0`), send status every ten
seconds without changing that setting. An unreadable, invalid, or positive
timeout below three seconds prevents streaming and follows safe failure
reporting and the existing reconnect loop; never guess a default after a
failed read. This avoids a new environment variable or an assumption that
every deployment uses PostgreSQL's default timeout.

Read the timeout again on every replacement connection, without periodic
queries during streaming. The runbook must explain that lowering the timeout
on an existing connection can cause a disconnect before reconnect reads the
new value; coordinate a consumer reconnect when reducing it. Liveness assumes
a functioning event loop and transport, and is not a guarantee through a
process stall longer than the timeout.

Serialize all feedback on the owning connection's acknowledgement queue.
Select the current safe LSN when the feedback is sent, not when the heartbeat
is queued: a completion acknowledgement may have advanced it in between.
Heartbeat feedback does not advance a checkpoint or the safe position; only
successful completion feedback for the contiguous durable terminal prefix
may do so. Keep at most one heartbeat pending or in flight per connection,
coalescing additional timer ticks and requested-keepalive responses instead
of growing a heartbeat queue. Admission and storage waits do not hold the
feedback queue.

A heartbeat or completion-feedback send that throws or returns `false`
while its connection still owns the work ends that connection and its
heartbeat work, then uses the existing five-second reconnect loop. Do not
silently swallow completion-feedback failures and leave a completed prefix
without another opportunity to acknowledge it. Preserve consumer-owned
pending dispatch work and request retry timers, then rebuild the connection's
checkpoint associations through safe replay. Report the failure once through
the existing safe connection failure reporting. A stale callback or one
running after shutdown cannot send feedback, trigger a replacement reconnect,
or change the replacement connection's state.

A successful return from the pinned library's acknowledgement method means
the client send path completed; it is not a server confirmation that the
feedback was received. The safe position starts at the server's confirmed
flush LSN and may subsequently track successfully sent completion feedback
for a contiguous durable terminal prefix. Database verification must observe
the server's real confirmed flush position rather than infer it from that
return value.

Use existing connection failure reporting and slot-health, queue-age, and WAL
retention signals. Add no heartbeat metric, alert, or per-tick log. The
runbook must distinguish an active connection from dispatch progress: keeping
it alive does not release WAL pinned by unfinished requests. Standby
ownership/failover and terminal-row retention remain separate work.

Verification requires both deterministic schedules over the real consumer
and pinned replication library, and a focused PostgreSQL/WAL regression.
Deterministic schedules cover feedback while startup or a data handler is
blocked, the safe contiguous prefix, bounded pending heartbeat work, cleanup
on subscription failure, send failure, reconnect and shutdown, and stale
callbacks after replacement. They also cover absent or unreadable initial
positions, disabled, unsupported and unreadable sender timeouts, and both
`false` and rejected feedback sends on current and superseded connections.
A real database regression uses a shortened
sender timeout (approximately six seconds), a 450-request routine retry
backlog, and a blocked later routine commit. Observe the same active sender
PID over multiple timeout windows, a confirmed flush position that cannot
pass unfinished work, a later eligible password reset using protected
capacity, and eventual drain when capacity becomes available. Checking only
that the slot is active at the end cannot distinguish survival from a
reconnect. The regression must fail against the pre-fix consumer. Preserve
production retry delays and use controlled provider behavior rather than
external provider calls.
