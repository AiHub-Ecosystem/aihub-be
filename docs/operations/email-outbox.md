# Email outbox: dispatch and operational signals

This runbook describes the Email Delivery Request lifecycle, the accepted
dispatch controls in [ADR-0117](../adr/0117-prioritize-and-pace-email-outbox-dispatch.md),
and the operational signals to alert on. The outbox lifecycle is decided in
[ADR-0074](../adr/0074-transactional-email-outbox.md). ADR-0117's dispatch
controls and alert rules are implemented in this release; they become active
when the release and migration are deployed.

## The alerting boundary

**No alerting transport ships in this repository.** There is no broker, no
webhook client, no PagerDuty or Opsgenie integration, and no notifier
abstraction, because there is no runtime that owns a delivery to an alert
backend. ADR-0074 requires that a terminal failure _trigger an alert_; it does
not require the application to be the thing that pages.

AIHUB emits the signals monitoring consumes and stops there:

| Signal                                                                     | Where it is read                             |
| -------------------------------------------------------------------------- | -------------------------------------------- |
| `aihub_email_delivery_failed_total{kind="..."}`                            | `/metrics` on each application instance      |
| `aihub_email_outbox_oldest_queued_age_seconds{kind="..."}`                 | `/metrics`, read from Postgres               |
| `aihub_email_delivery_cancelled_timestamp_seconds{kind,reason}`            | `/metrics`, read from durable rows           |
| `aihub_email_refund_outcomes_total{kind,state}`                            | `/metrics`, process-observed outcomes        |
| `aihub_email_refund_unresolved_age_seconds{kind}`                          | `/metrics`, read from unresolved intent rows |
| one `ERROR` log line per terminal failure, context `[EmailOutboxDispatch]` | the instance log                             |
| one `ERROR` log line per provider credential outage, same context          | the instance log                             |

Prometheus scrapes each environment's `/metrics` endpoint through a dedicated
loopback-only Nginx listener on the Production host and the restricted SSH
tunnel. Public API and Sandbox `/metrics` paths remain blocked; see the scrape
and firewall setup in [aihub-observability.md](aihub-observability.md).

Configuring the rule that turns those into a page is deployment-owned
([`deploy-vps.md`](deploy-vps.md)). That split is deliberate: adding a broker to
the application would put a third-party availability dependency in the same
process as request handling, and would make an alert delivery failure
indistinguishable from the delivery failure it was reporting.

The seam is a single function,
`reportTerminalEmailDeliveryFailure` in
`src/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler.ts`. It is the
one place a terminal failure becomes observable, so a change to alerting
plumbing has one function to move rather than a policy scattered across the
dispatch path.

## Accepted #438 dispatch controls

The controls keep one poller and database per environment while sharing a
send-rate reservation across Production and Sandbox. They require the #438
release and migration in each enabled environment.

Before enabling the shared cap, an operator must:

1. Check the Resend team's current `rate_limit.limit` and
   `rate_limit.duration` in the [Account Usage API](https://resend.com/changelog/account-usage-api).
2. Set `AIHUB_EMAIL_SEND_RATE_LIMIT` to a positive cap no greater than the
   verified limit, and `AIHUB_EMAIL_SEND_RATE_DURATION_MS` to the verified
   duration converted to milliseconds. The limiter spaces reservations by
   `ceil(duration_ms / limit)`; use the same values in Production and Sandbox.
   AIHUB will not query Resend at runtime.
3. Point both environments at the same dedicated limiter Redis URL/keyspace.
   Keep it separate from the environment-specific `REDIS_URL` values.
4. Record the verified limit, duration, configured cap, and date checked here.
   Do not record the Resend API key.

Production and Sandbox require the same positive
`AIHUB_EMAIL_SEND_RATE_LIMIT` and `AIHUB_EMAIL_SEND_RATE_DURATION_MS` values.
The runtime fails startup if either is missing in production mode. Do not
deploy the release while the verification record below is pending.

| Resend Usage API limit | Duration | Configured cap | Verified on |
| ---------------------- | -------- | -------------- | ----------- |
| 10 requests            | 1000 ms  | 10             | 2026-10-22  |

The limiter fails closed: if it cannot reserve a send slot, the request stays
queued without spending an attempt. Do not configure a per-instance fallback.
Once implemented, the queue-age rule below alerts on this condition. The cap
covers both environments, while priority and invitation fair share apply only
within each environment; Sandbox can consume account send capacity also used by
Production.

Dispatch order within each environment is password reset, verification
(registration and resend share the same kind), MFA enabled/removed notices, then
invitations. Rows within a priority tier remain oldest first. When invitation
groups compete, a ten-row batch allows at most five invitation rows for any one
Organization and at most five for any one inviter while another group still
has eligible invitations. If a competing group's entire queue fits within its
share, the remaining group can use those slots to fill the batch. Queued rows
carry opaque Organization and inviter IDs and clear them at terminal state.
Older invitation rows without those IDs are
temporarily treated as one legacy group; their ciphertext is not opened for a
backfill.

## What is emitted

One event and one increment per terminal failure, normally exactly once and at
least once (see the end of this section):

```text
aihub_email_delivery_failed_total{kind="verification_email"} 1
```

```text
ERROR [EmailOutboxDispatch] email delivery request edr_01J00000000000000000000000 exhausted its attempts kind=verification_email error=provider_rejected
```

The event is raised once, on the attempt that used the last of a request's three
attempts, not once per attempt. A retried request emits nothing, so the counter
measures abandoned requests rather than provider trouble.

A request that used its last attempt is only given up through this same
notification path. Emitting it directly from the transition would race the
reconciler on the other instance, which can claim the row the moment that
transition commits, and two instances would report one failure.

An attempt is reserved before the provider is called, so a process that dies in
between leaves a row that is `queued`, already at the cap, and excluded from
every later claim — it would keep its ciphertext and stay silent. Each pass
gives such a row up as `failed` with `last_error_code = 'outcome_unknown'`
before it claims anything, so no fourth provider call is made and the alert
still goes out. That code means the outcome of the last attempt was never
recorded, which is different from `timeout` or `provider_rejected`: neither the
provider's answer nor its failure was ever observed.

A process can exit between the write that makes a request terminal and the
callback that emits its event, which would lose the alert for good: the row is
terminal, so no later pass claims it. The row therefore records when its
notification went out (`failure_reported_at`), and every pass reconciles the
terminal rows that have no such record before it ends. A pass that starts after
the one that failed a request still emits its event, and a request whose
notification is already recorded is not claimed again.

Reconciling takes a lease (`failure_notify_lease_expires_at`) rather than
recording the report immediately, because both halves matter. Two instances
reconciling at once must produce one event between them, so the claim excludes
the other instance; and an instance that dies, or a callback that throws, must
not consume the alert, so the row stays claimable until the signal was actually
emitted. A live lease with no `failure_reported_at` is therefore an alert this
instance is still owed, and it becomes claimable again when the lease lapses.

The dispatch lease fences the writer as well as excluding the other instance.
A batch that outruns its lease — a database stall, a paused process — can be
reclaimed, and the instance that lost the row may still be holding it in memory.
Every transition after a claim therefore requires that `lease_owner` still be
this instance, so the stale one's update matches nothing instead of spending an
attempt the new owner is spending or clearing the new owner's lease.

The notification lease is fenced the same way (#989). Each claim's identity is
the lease expiry it wrote: a later claim is only possible once that instant has
passed, and writes a strictly later one. Recording the report and handing the
claim back both require the row's lease to still be that value, so a reporter
whose lease lapsed while another instance claimed the row changes nothing; it
neither records nor releases the newer claim.

Reporting is therefore at least once, not exactly once. The signal is emitted
before the report is recorded, and the metric, the log line and the database are
not one transaction: if recording fails after the signal went out, or the
process stops in between, the row is claimed again and the same request id is
reported again. A rare repeat is the price of never losing a terminal failure.
Treat the request id in the log line as the key when counting distinct
failures.

## Terminal delivery failure

`AIHUBEmailDeliveryTerminalFailure` fires when
`aihub_email_delivery_failed_total` increases in a 15-minute window, summed per
`job` and `kind`. Attempts run at 0, +1 minute, and +5 minutes, so the window
covers one whole retry schedule. It is `warning`, the same as the other email
alerts. The counter is exposed at 0 for every kind when the application starts;
without that, Prometheus reads the first failure of a kind after a restart as no
increase.

`kind` separates the delivery flows (`verification_email`,
`password_reset_email`, `organization_invite_email`,
`mfa_enabled_notification`, `mfa_removed_notification`,
`mfa_recovery_codes_regenerated_notification`, `password_changed_notification`,
`account_closure_confirmation_email`, `api_key_near_expiry_notification`).
`job` says whether it was Production or
Sandbox. A `kind`-specific rise points at that flow's recipient domain or its
`from` address, which is the usual cause.

First steps:

1. Read the failed rows with the query in
   [What an operator can read](#what-an-operator-can-read). Quote the `id`, never
   an address.
2. Read `last_error_code`. `timeout` means the attempt
   ran past the five-second provider timeout; `provider_rejected` means the
   provider declined the API request; `provider_permanent_rejection` means a
   `400` or `422` response ended the request after one attempt;
   `payload_changed_suppressed` means Resend stored an earlier handoff under
   the stable key with a different payload, so the earlier version may have
   been delivered and the
   re-rendered version was suppressed instead of being sent again under a
   fresh key, which would duplicate it (#2405);
   `outcome_unknown` means the outcome is not known: a process died after
   reserving the last attempt (see above), or a `409` conflict could not be
   classified (reason `unknown`), so
   an earlier attempt may have been delivered; `payload_unreadable` means the stored payload
   never reached the provider because it was corrupt or invalid;
   `key_unavailable` means its envelope named a key version the instance no
   longer holds. `delivery_window_expired` means the Account closure
   confirmation reached its deadline without recorded provider acceptance.
   Nothing else about the provider's answer survives to this
   point, by design.
3. If `EmailProviderOutage` is also firing, the provider is the cause; follow
   [Provider-wide outage backoff](#provider-wide-outage-backoff-adr-0122-410).
4. If one `kind` fails and the others do not, check that flow's recipient domain
   and the `from` address first.

### A payload that cannot be opened (`payload_unreadable`, #439)

A request whose payload fails authentication or is not the shape its kind needs
is failed with `payload_unreadable`, not cancelled, so it raises the same
terminal-failure counter, log line and `AIHUBEmailDeliveryTerminalFailure` alert
as a provider failure. Its payload is erased and nothing is sent. The causes are
a ciphertext copied from another row or kind, an altered ciphertext, a key id in
Vault that now holds other material than when the row was sealed (a key id is
never reused, see `ops/vault/README.md`), and plaintext that no handler accepts.
The log line for this failure reads
"exhausted its attempts" like any terminal failure, though no attempt was made:
the code in the line is what tells them apart.

### A queued payload references a missing key (`key_unavailable`, #266)

At startup, the scheduler reads key versions named by queued ciphertexts and
logs any version absent from its keyring before the first poll. If dispatch then
claims such a request, it fails it with `key_unavailable`, erases the payload,
and emits the same terminal-failure metric, log event, and alert as a provider
failure. The log contains the request id, kind, and bounded error code only. If
the startup report appears, restore the missing version and restart before the
first poll to keep those requests deliverable.

Before removing an old key, verify that no queued payload still names it. The
Vault runbook has the read-only query and full rotation order.

#### Release order for `key_unavailable`

`last_error_code` is validated against each image's accepted vocabulary. Ship a
reader release that accepts `key_unavailable` without writing it, and deploy it
to every instance before the release that starts recording this code. The
database constraint already permits bounded lowercase codes; no migration is
needed.

## Provider response classification

The Resend adapter passes the HTTP status, `Retry-After`, bounded idempotency
conflict classification, and parsed provider message metadata to the poller.
Its bounded body parser discards raw provider response content. Its single POST
sets `redirect: 'error'`: a provider-supplied 3xx is a refused transport outcome,
never a second request, so the message body, recipient, and `Idempotency-Key`
cannot reach another origin. No `Location` value or payload is logged; a 3xx
returned directly by an injected fetcher is still classified as a non-success
provider status.

- `400` and `422` are terminal. The request fails after one attempt with
  `provider_permanent_rejection`, then uses the existing durable terminal
  failure signal.
- `401` and `403` indicate a provider credential configuration problem. The
  attempt count and previous `last_attempt_at` are restored, the request stays
  queued for five minutes, and that poller pauses the rest of its claimed batch
  and skips new claims for the same interval. It emits one bounded
  `ERROR [EmailOutboxDispatch]` configuration signal until a send succeeds.
- `429` restores the attempt count and defers at least until `Retry-After`.
  Delta-seconds and HTTP dates are accepted; an absent or invalid value uses a
  60-second delay. The retry timestamp is stored in the lease expiry so the row
  cannot be claimed early.
- A recognized `409 concurrent_idempotent_requests` restores the previous
  attempt count and timestamp through the owner-guarded refund and reports
  `deferred`. The retry deadline is at least 60 seconds after the response,
  extended by a longer valid `Retry-After` delta-seconds value or HTTP date.
  Missing, malformed, zero, short, and past values use the 60-second minimum.
  The recovery guarantee and changed-payload classification appear below.
- Any other `409` — including one whose body is truncated, unparseable, or
  carries an unknown name — proves neither documented conflict, so it ends
  the request bounded as `outcome_unknown` with reason `unknown` at once
  (#2405). It is never burned through `provider_rejected` attempts, and no
  payload change is asserted without evidence.
- Other non-success responses, including unclassified `4xx` other than `409`,
  retain the normal bounded retry schedule and `provider_rejected` code.

### Release order for the permanent rejection code

The current reader rejects an unknown `last_error_code`, which can abort a
claim of unreported terminal failures. Add `provider_permanent_rejection` to
the reader's accepted vocabulary in a reader-only release while continuing to
write `provider_rejected`. After that release is deployed to every instance,
release the writer that stores `provider_permanent_rejection` for `400` and
`422`. Do not deploy the new writer while any older reader remains active.

### Release order for the payload-changed suppression code (#2405)

`last_error_code` is validated against each image's accepted vocabulary, so
the writer that stores `payload_changed_suppressed` ships only after a
reader release that accepts the code without writing it is deployed to
every instance. Do not deploy the writer while an older reader remains
active: it would reject the terminal-failure claim for such a row.

The configuration pause and its one-alert suppression are per poller process.
If several application instances independently observe the same credential
problem, each can emit one signal until one of its sends succeeds.

### Release order for the bound payload envelope (#439)

A payload is sealed in an envelope that names its version. Version `v1` carries
no associated data. Version `v2` authenticates the request it belongs to, so a
ciphertext copied onto another row or kind does not open. A `v1` reader cannot
open `v2`, so the writer release waits until every instance can read both
versions:

1. **Reader release.** Every instance opens `v1` and `v2` and accepts the error
   code `payload_unreadable`, and still writes `v1`. The poller fails an
   unreadable payload with `payload_unreadable` and emits the terminal-failure
   signal.
2. **Writer release**, only after the reader release is running on every
   instance of Production and Sandbox, and the previous slot has stopped.
   Instances write `v2`; unreadable payload behavior stays the same.
3. **Drain.** Rows sealed as `v1` leave the queue within 24 hours for the
   credential kinds (the longest credential lifetime) and within 14 days for
   `api_key_near_expiry_notification` (its notice window), plus one sweep
   interval. Keep the `v1` reader until then.

Never deploy the writer release while an older reader can still claim a row, and
never roll back past the reader release while `v2` rows are queued: an image
that cannot open `v2` fails them as `payload_unreadable` and emits the terminal
signal. The operator CLI seals notices too
(`src/cli/clients/operator/operator-notification-client.ts`), and
it runs from the same image: move it through the same two releases in the same
order, and do not run its sweep from an older image after the writer release.

## Provider-wide outage backoff (ADR-0122, #410)

HTTP `5xx`, `429`, timeouts, and rejections from the configured Resend `fetch`
call open one account-wide circuit across Production, Sandbox, and all poller
instances. Those failures do not consume request attempts. The shared
full-jitter backoff starts at five seconds and caps at five minutes; a valid
`429 Retry-After` remains a minimum and can extend the cooldown. After each
cooldown, one real queued request is allowed as the account-wide probe. `5xx`,
`429`, and transport failures keep or extend the circuit; any other HTTP response
closes it. `401` and `403` close the outage circuit because the provider
responded, while retaining the existing per-poller five-minute configuration
hold. Message-specific failures keep the #449 classification.

A success closes the circuit only if no failure was recorded after that send
began (#441). The permit carries the circuit's failure count, and the close is
skipped when the count has moved: a `429` cooldown written while an older send
was in flight survives that send's success, and a probe owner hands back its own
probe instead of clearing the state. If the shared failure write itself fails,
the poller's local fallback pause is measured from the clock after the failure,
not from when the provider answered, and a later `Retry-After` still wins.

The unlabeled gauge `aihub_email_provider_outage_duration_seconds` reports the
shared circuit's current duration on `/metrics`. The `EmailProviderOutage`
rule fires after five minutes only while queued mail exists. The per-kind
oldest-queued-age alert remains at 15 minutes. Account-wide protection is fully
active after the #410 release is deployed to every Production and Sandbox
poller. Redis stores this circuit state temporarily; if Redis loses it, a poller
can send an early probe, and the next provider-wide failure opens the backoff
again. Pollers fail closed while Redis is unavailable.

The stable outbox request ID remains the Resend idempotency key. Resend retains
those keys for 24 hours. The `api-key.near-expiry` notification can remain
queued for up to 14 days under ADR-0120, so an ambiguous handoff retried after
Resend's 24-hour retention expires may send a duplicate. Preserve the 14-day
notification window; the no-duplicate guarantee applies only within the
provider's key-retention period.

A retry inside that period can still meet a `409` for the key (#441). Resend
answers `concurrent_idempotent_requests` while an earlier attempt under the key
is in flight. Under #1390 the poller refunds its reserved attempt, keeps the
request queued, and schedules each retry at least 60 seconds after receiving
that response. A longer valid `Retry-After` extends this minimum. Repeated
conflicts and requests with two consumed attempts follow the same refund policy.
The stable request ID is reused for every provider handoff. Existing claim
eligibility and capacity limits can delay the actual handoff further. Each
provider request keeps its rate-cap and daily-budget charges. Queued age and
first-handoff evidence remain available, and credential expiry, actionability,
and per-kind stale settlement still govern the delivery window.

outstanding refund while it still owns the row. An obsolete worker respects a
The poller first persists a bounded refund intent tied to the reservation
generation, then commits the attempt restoration. This makes a confirmed
non-consuming result recoverable after process death. Any later poller applies
the same intent before stale and exhausted-request settlement. A later
reservation cannot overtake an unresolved intent. A reservation with no refund
intent, such as process death before the provider result was classified, stays
consumed and can settle as `outcome_unknown` after its lease expires.

### Refund attribution and investigation

`aihub_email_refund_outcomes_total` counts `classified`, `committed`,
`unresolved`, and `refused` transitions by bounded email kind. It is a process
counter and resets on restart. `aihub_email_refund_unresolved_age_seconds` is
read from durable rows and reports the oldest unresolved intent per kind, with
unknown persisted kinds folded into `kind="unknown"`. Alert when that age
continues rising beyond the normal five-second reconciliation interval.

For an alert, inspect only request ID, kind, attempts, generation, lease expiry,
refund commit timestamp, and the bounded refund reason. Do not select payload or
recipient columns. A pending intent normally resolves on the next poller pass.
If it does not, check database availability and whether the request lease and
intent columns continue to change. A terminal `outcome_unknown` with
`outcome_unknown_reason = 'lease_expired_exhausted'` means the attempt reached
the three-attempt cap without a durable classified refund.

Resend answers `invalid_idempotent_request` when the retry's payload differs
from the earlier attempt's, for example because a near-expiry notice re-read
a renamed Organization or a changed account address, or because a credential
email's Customer Web base URL changed. Resend stores a successful keyed
request, so that answer proves an earlier handoff was stored under the key:
the earlier version may have been delivered, and the request ends at once as
`failed` with `payload_changed_suppressed` and alerts with that code. The
re-rendered payload is not sent under a fresh key, which would deliver a
second copy; the distinct code separates this known suppression from
`outcome_unknown`. A `409` whose body cannot be classified instead ends
bounded as `outcome_unknown` with reason `unknown`, without asserting that
the payload changed. If the store rejects that write, the poller keeps retrying it at
the start of each pass and claims nothing until it lands.

The crash window before the first handoff record is staged is a bounded
tradeoff (#2405, ADR-0074). When the provider response arrives but the
process dies, or the staging write fails, before that record commits, the
attempt stays spent — unlike a transport error classified in-process, which
is refunded. A live process still gets a second durable write in the
acceptance transition, and a later accepted retry stages its provider ID
while preserving the first-handoff timestamp (#2339), so recovery settles
from that ID without sending again. Only repeated deaths in that narrow
window can exhaust a delivered email into `outcome_unknown`; refunding
unrecorded attempts on recovery was rejected because it would break the
hard three-attempt cap.

Retry and deferral times are read after the preflight that precedes them. A
failed attempt's `last_attempt_at` is when the provider answered, and a
limiter, circuit, or budget wait starts when that dependency answered, so slow
preflight never makes a row claimable early.

## Credential expiry alerts; other cancellations do not

A request is `cancelled` when its credential is superseded, expired, revoked, or
otherwise no longer actionable before handoff — a user resends a verification
email, an invitation is revoked, or the invitation's Organization is suspended.
The dispatcher writes only two `cancel_reason` values: `credential_expired`
and `not_actionable`, which covers every other case. The schema still admits
`credential_superseded` and `credential_revoked`, but no current writer
produces them (#441). Superseded, revoked, and other non-expiry cancellations
remain expected lifecycle handling and do not alert.

A suspended Organization's queued invitation email is cancelled at send time,
including one queued before the suspension: the credential check reads the
Organization's status with the invitation (#441).

Credential expiry is different: an increase in queued credentials expiring
before dispatch is an operational failure signal. The bounded cancellation
metric labeled by `kind` and `reason` reads durable outbox state, and the alert
selects only `reason="credential_expired"`. A process restart after the
database transition does not lose the signal. Routine cancellations remain in
the durable request status and the bounded cancellation metric.

A credential-bearing request older than the longest credential lifetime (24
hours) is also cancelled as `credential_expired`, at the start of every pass
and without being opened. MFA notices have no credential; an equally old MFA
notice is cancelled as `not_actionable`. Both paths erase the queued payload
without opening it.

An Account closure confirmation can be sent after the canonical address has
been erased from the User Account. The outbox retains the address in its
encrypted payload until provider acceptance or terminal failure. After 24 hours
from enqueue, the poller starts no new send. Once any live lease settles or
expires, a still queued request fails with `delivery_window_expired` and its
payload is erased. The existing terminal failure alert reports the request ID
and kind.

Deploy the schema and reader for `account_closure_confirmation_email` to all
dispatchers before deploying the self-closure producer from a later release
under ADR-0128. A predecessor skips rows of an unknown kind and leaves them
queued. Once the producer runs, the reader release can still drain those rows
after a rollback.

## Queue backlog: when dispatch stops

The terminal-failure counter only moves when a request gives up. If no instance
dispatches at all — the WAL consumer is not connected or every targeted claim
errors — nothing gives up, and that counter stays flat. Queue age and WAL slot
health cover that case:

| Signal                                                     | Meaning                                              |
| ---------------------------------------------------------- | ---------------------------------------------------- |
| `aihub_email_outbox_queued{kind="..."}`                    | Email Delivery Requests waiting for dispatch         |
| `aihub_email_outbox_oldest_queued_age_seconds{kind="..."}` | how long the oldest waiting request has been waiting |

Both are read from the table at scrape time rather than from the poller, so they
keep rising while dispatch is stopped. If the table cannot be read, the series
disappear instead of repeating their last value, so an `absent()` rule catches
that too. For these two gauges, `kind` is the only label.

A #438 alert fires when oldest queued age exceeds 15 minutes for any `kind`.
The Prometheus rule is in `ops/monitoring/alert.rules.yml`. A healthy request
is sent on its first pass (every 5 seconds) or retried
at +1 and +5 minutes, so 15 minutes is past the whole retry schedule. A missing
key version is reported at startup and recorded as `key_unavailable` when the
request is claimed; it appears in the terminal-failure signal instead.

Read `aihub_redis_unavailable_total{seam="email_send_rate"}` first: it counts
every time the send-rate limiter could not get a send permit, a rate
reservation or a recorded provider failure from Redis (Redis absent, a command
that failed or timed out, or a reply the script never returns). A real denial,
such as the next send slot not being due yet or the provider cooling down, is
not counted. A counter that rises with `deferred` means the limiter's Redis, not
the provider, is what stops dispatch.

`deferred=N` in the per-pass log line counts requests handed back without an
attempt. A steadily non-zero value usually means the send-rate Redis is slow or
unavailable, and a queued row with `attempts = 0` and a `lease_expires_at` a few
seconds ahead of now points at that:

- The send-rate Redis answers more slowly than its command timeout, or not at
  all, so no send permit or reservation is granted. Every pass hands the request
  back after 5 seconds and nothing is sent. Measure a round trip to that Redis
  from the application container before changing anything else.

## Backpressure refusals (#635)

The queue-age gauges above are what an operator reads; the API reads the same
queue to decide whether a new request can still be honoured. `POST
/v1/auth/register`, `POST /v1/auth/resend-verification`, `POST
/v1/auth/forgot-password` and `POST /v1/organizations/{organization_id}/invitations`
ask the outbox for the age of its oldest queued request of the kind they would
add. When that age has used 75% of the credential lifetime, the route answers
`503 EMAIL_DELIVERY_BACKLOGGED` with `Retry-After` and writes nothing: no
account, token, invitation or delivery request, and no rate-limit budget is
spent. A 24-hour verification or invitation token therefore refuses past an
18-hour backlog, and a one-hour reset token past 45 minutes.

`Retry-After` is the time the oldest request has left before it expires, held
between 30 seconds and 15 minutes so a client checks again soon. The age is read
from the same query as the gauges, shared for 10 seconds between requests. When
that read fails the request is admitted as before: a missing signal does not
refuse sign-ups.

`aihub_email_outbox_backpressure_refusals_total{kind}` counts refusals, and
`AIHUBEmailOutboxBackpressureRefusing` warns when it rises. A rising count
means dispatch is not keeping up: read `AIHUBEmailOutboxQueueAgeAboveBound`
first, then the provider circuit and the send-rate limiter in the sections
around this one. The refusals end by themselves once the oldest request is sent
or expires.

## Shutdown (#833)

Every serving instance runs the WAL consumer and may have one targeted dispatch
in flight. Shutdown stops the replication connection and retry timers while
the request's provider call finishes before its database clients close:

1. The server marks shutdown as begun. The consumer closes its replication
   connection and cancels retry timers, so no new targeted claim starts.
2. A provider call already in flight records its outcome. That work counts
   toward the background drain in [deploy-vps.md](deploy-vps.md), so the database
   pool stays open until its durable transition finishes.
3. Any message without a durable terminal outcome remains unacknowledged and
   replays from the slot after restart. Only then do Redis and Postgres clients
   close.

A normal shutdown spends no extra attempt for a message it did not start. One
provider call takes at most the five-second attempt timeout, plus its short
durable state writes.

The drain itself has a limit. If background work outlasts that background drain, closing
the server fails, the process exits with status 1, and the Redis and Postgres close
hooks do not run. That is how every kind of background work behaves, not only the
outbox. A request left mid-send is recoverable: its lease lapses, and the stable
provider idempotency key keeps a retry from sending the message twice.

## Send-rate limiter Redis unavailable

`AIHUBEmailSendRateRedisUnavailable` fires when
`aihub_redis_unavailable_total{seam="email_send_rate"}` has risen for 10
minutes. The send-rate limiter keeps its pacing and the provider-outage state in
a Redis shared by every environment. When it cannot get an answer from that
Redis it refuses to send and hands the request back, so email queues up without
a single terminal failure. The queue-age alert fires too if it lasts 15 minutes.

First steps:

1. Confirm `deferred` stays above zero in the per-pass log line and that queued
   rows have `attempts = 0`.
2. Check the Redis answers at all from the application host: the counter counts a
   Redis that is absent, a command that fails or times out, and a reply the
   script never returns.
3. A refused key or command (`NOPERM`) is swallowed, so the log shows nothing.
   Compare the Redis user's access list with the line in
   `ops/vault/README.md`; a change to the limiter's scripts needs the matching
   change there.
4. A command that takes longer than the limiter's command timeout fails every
   time. Compare the timeout with the application's round trip to that Redis
   ([Redis round trip and command timeouts](redis-round-trip.md)) before
   changing anything else.

## What an operator can read

The durable row keeps delivery state and attempt evidence after the payload is
erased, so a failed request can be investigated without reading an address, a
raw credential, or a message body. `credential_id` is an opaque id, but an
operator who can read the matching invitation or token row can link the request
to its recipient:

```sql
SELECT id, kind, status, provider_message_id, attempts, last_attempt_at,
       last_error_code, cancel_reason, credential_id, created_at, completed_at,
       failure_reported_at, failure_notify_lease_expires_at
FROM email_delivery_requests
WHERE status IN ('queued', 'provider_accepted', 'failed')
ORDER BY completed_at DESC;
```

`provider_message_id` is the opaque identifier Resend returned for an accepted
message. Use the outbox `id` as the internal correlation handle, then use this
column when inspecting the matching Resend delivery event. A null value on a
`provider_accepted` row can come from historical data or an accepted response
without a usable ID. The bounded counter
`aihub_email_provider_message_id_parse_error_total` records current parsing
failures by email kind and `missing` or `malformed` reason. The ID is stored
in Postgres only and must not be copied into logs, metrics, or customer responses.

A `queued` row with a non-null `provider_message_id` is an accepted handoff
whose terminal transition is being recovered. The poller settles that row
without calling Resend again.

To correlate one request, bind its outbox ID as `$1` in this read-only query.

```sql
SELECT id, status, provider_message_id
FROM email_delivery_requests
WHERE id = $1;
```

On a terminal request `payload_ciphertext` is `NULL` and the lease columns are
released. `attempts` is the count used, `last_error_code` the bounded cause, and
`completed_at` when the request was given up on. For a `cancelled` row read
`cancel_reason` instead; `last_error_code` is not set.

`credential_id` names the verification token (`evt_`), password reset token
(`prt_`), or Organization Invitation (`oiv_`) the request was sent for, and is
`NULL` for notices and for rows queued before #441. An `invitation.sent` or
`invitation.resent` audit event records the request it queued as
`detail.emailDeliveryRequestId`, so support can follow an invitation to its
email and back without matching timestamps.

Three states an operator will meet need attention outside the poller:

- `failure_reported_at IS NULL` on a `failed` row means an instance still owes
  its alert. The next pass reconciles it.
- A `failed` row with `last_error_code = 'key_unavailable'` means dispatch found
  a queued payload sealed under a removed key version. Its payload is erased;
  the startup report should have named the version before the first poll.
- A `queued` row with `attempts` at the cap lost the outcome of its last attempt,
  so no pass can retry it or finish it. It is given up on deliberately rather
  than called a fourth time, and the payload stays until the row is resolved by
  hand.

The `id` is safe to quote in a ticket. It is the correlation handle between the
alert, this row, and the instance that emitted the event.

## Resend Delivery Event receiver

`POST /internal/webhooks/resend` authenticates the original request bytes
with the three Svix headers and a five-minute clock window. A committed event
or duplicate receives `204`. Signature refusal receives `401`, malformed event
data receives `400`, and the 1 MiB body ceiling receives `413`. Missing webhook
configuration and post-verification persistence or encryption failures receive
`503` so Resend retries. Keep host time synchronized.

Release N accepts the optional `resend.webhook_secret` bundle field and
`RESEND_WEBHOOK_SECRET` in env mode. The CI boot document keeps the existing
bundle shape to exercise an unprovisioned receiver. Deploy the reader before
release N+1 adds `webhook_secret` to the Resend Vault bundle, provisioner and
`ops/vault/templates/runtime-secrets.json.ctmpl`. Configure the Production and
Sandbox endpoints in Resend for `email.bounced`, `email.complained` and
`email.delivered` and provision each endpoint's own signing secret. This is the
reader-first rollout required by ADR-0128 and ADR-0223.

The captures in `test/fixtures/resend/*.capture.json` came from three live
Resend test-address messages on 2026-12-04. Each fixture preserves the raw bytes
as base64 and the received Svix headers. Its signing key belongs to the
temporary capture webhook, which was deleted after verification. The retained
fixture key allows deterministic signature replay at the captured time.

Permanent bounces and complaints list the normalized recipient deployment-wide.
Distinct delivery IDs update event count and minimum/maximum occurrence times.
The earliest occurrence determines the reason, with the first commit winning a
tie. Operator removal preserves its closed audit row, and a later qualifying
event creates a fresh active listing. The writer finds active entries through
every retained key fingerprint and re-encrypts matched entries under the current
key. Retain earlier key material while rows still reference it and coordinate
key retirement with the operator lifecycle work in #2240.

For one outbox request, bind its ID as `$1` to correlate current event metadata.

```sql
SELECT event.svix_id, event.event_type, event.bounce_type,
       event.occurred_at, event.received_at
FROM resend_webhook_events event
JOIN email_delivery_requests request
  ON request.provider_message_id = event.email_id
WHERE request.id = $1
ORDER BY event.occurred_at, event.received_at;
```

The hourly scheduler purges joined events 30 days after receipt and unmatched
events after 7 days. A provider ID committed later is considered by the next
read or purge. Cleanup failures emit `resend_webhook_event_cleanup_failed`.
`aihub_resend_webhook_total` counts responses with bounded `event_type`,
`outcome`, `failure_class` and `http_status` labels. Inspect these signals and
database rows when diagnosing retries. [ADR-0223](../adr/0223-resend-delivery-event-receiver.md)

### Resend delivery event operations

The receiver exposes three bounded alert families in the `aihub-email-outbox`
group. `AIHUBEmailHardBounceRateHigh` uses first provider handoffs and verified
permanent-bounce events over 24 hours. It requires 100 handoffs and 3 events,
then warns above 2% and becomes critical above 4%. `AIHUBEmailComplaintRateHigh`
uses the same denominator, requires 2 events, warns above 0.1% and becomes
critical above 0.3%. `AIHUBEmailResendWebhookSilent` warns when a tier has at
least 20 provider handoffs in six hours and no valid signed webhook event in
that window. Missing series and an idle tier do not fire these alerts.

Start with the alert's `job` and the bounded metrics. A rising `unmatched`
classification means Resend supplied a verified event before or without a
matching `provider_message_id`; it still contributes to sender-reputation
rates. A zero event count with no accepted handoffs is idle traffic. A zero
valid-event count with accepted handoffs is a webhook path problem.

Check the Resend dashboard's webhook delivery attempts for the endpoint and
confirm the endpoint is the active Production or enabled Sandbox URL. Verify
the Vault `resend.webhook_secret` bundle field is rendered in the runtime
secret document without printing it. Check the application health and the
`aihub_resend_webhook_total` response outcomes. A `401` indicates signature or
clock mismatch, `400` indicates a signed payload boundary failure, and `503`
indicates missing secret or a post-verification persistence failure.

Restore the route, clock, Vault field or database dependency before replaying a
delivery. Use Resend's delivery-attempt retry or provider-supported replay so
the request passes the same signature verification, body validation and
`svix-id` deduplication path. Do not insert rows directly or use a local bypass.

Operators inspect listings with:

```text
bun run cli email:undeliverable:list --target production
```

The command defaults to active rows. Use `--status removed|all`, `--limit` up
to 1000, and the returned opaque `--cursor` for subsequent pages. It prints
decrypted addresses only as deliberate operator stdout. To close an active
listing after verifying the provider evidence:

```text
bun run cli email:undeliverable:remove --target production --id <urc_id> --reason "mailbox restored"
```

Add `--dry-run true` to preview the close without writing. Removal stores the
operator request ID and `self_declared_operator` actor source, preserves the
closed audit row, and does not erase its ciphertext immediately. A later
permanent bounce or complaint creates a new active listing. Closed rows older
than one year are removed by the hourly email cleanup in batches of 5,000.

### Undeliverable Recipient key retirement (#2307)

The re-key commands run inside the tier's container to use its Vault-rendered
Email Outbox keyring through the runtime entrypoint, with a 1800 s timeout.
Do not print a keyring.

Resolve the active Production and Sandbox Compose services with
`APP_DIR="$PWD" ./scripts/ops/blue-green/blue-green-host.sh status` from the
deployment directory, and set `production_service` and `sandbox_service` to
those exact service names. A Sandbox command run in the Production app is
refused.

An active listing whose key version is absent from an instance's keyring
cannot be matched, so dispatch is held before any send capacity is spent:
no rate slot, daily budget, recipient allowance or attempt is taken, and
the request stays queued. A listing committed between that check and the
reservation statement still spends one row's capacity on that instance
(at most about one row per instance each time a hold appears) before the
reservation holds it; the ports cannot refund it. `aihub_email_outbox_undeliverable_key_held` is 1
for as long as mail is held, and `AIHUBEmailDispatchHeldUnavailableListing`
fires critical
after five minutes. The instance still boots. Restore the missing key, or
re-key the active listings (below), and dispatch resumes on its own. Never
remove a key that is still `current_key_id`: the keyring loader refuses to
start. A compromised key is switched away from and distributed first, then
removed once its active listings are re-keyed; closed rows under it become
unreadable and list as `address=<unavailable>`.

Rollout order, for Production and Sandbox separately, following
[ADR-0234](../adr/0234-keep-recipient-protection-across-outbox-key-retirement.md):

1. Distribute the new key version to every instance, keeping the old
   version current. Confirm from each instance's
   `email_outbox_keyring_loaded` start log that every serving and
   rollback-capable instance holds the new ID. A CLI snapshot is not proof
   of what the serving processes loaded.
2. Switch `current_key_id` to the new version and restart every instance.
   Confirm the new current ID and all loaded IDs in each start log.
3. Re-key and verify with the read-only reference counts first:

   ```sh
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     exec -T "${production_service:?resolve the active Production service}" \
     node scripts/runtime/runtime-entrypoint.mjs --timeout-seconds 1800 \
     scripts/cli/cli.mjs email:undeliverable:rekey --target production --to-key <version> --dry-run true
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     exec -T "${production_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
     --timeout-seconds 1800 scripts/cli/cli.mjs email:undeliverable:rekey \
     --target production --to-key <version>

   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     --profile sandbox exec -T "${sandbox_service:?resolve the active Sandbox service}" \
     node scripts/runtime/runtime-entrypoint.mjs --timeout-seconds 1800 \
     scripts/cli/cli.mjs email:undeliverable:rekey --target sandbox --to-key <version> --dry-run true
   sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
     --profile sandbox exec -T "${sandbox_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
     --timeout-seconds 1800 scripts/cli/cli.mjs email:undeliverable:rekey \
     --target sandbox --to-key <version>
   ```

   `--to-key` must be the loaded current key; any
   other value is refused. `--dry-run true` prints one
   `key_version=<version> active=<n> closed=<n>` line per version and writes
   nothing. A real run moves every active listing not under the target in
   bounded batches, preserving listing identity, reason, event count and
   event times; closed rows are never rewritten. The one-line JSON summary
   (`undeliverable_recipient_rekey`) reports scanned, rekeyed, changed,
   duplicate_active and unreadable counts. A duplicate active listing for
   one address (an instance lacking the target key created a second one)
   is reported in `duplicate_active_ids`; remove the older-key listing so
   the address stays blocked by the other, then rerun. There is no merge.
   Unreadable rows are skipped and counted and the run
   exits non-zero; an interrupted run still prints its partial
   `status: incomplete` summary, and rerunning resumes. Do not switch
   `current_key_id` while a re-key runs: source versions are snapshotted at
   the start of the run, so a switch mid-run cannot move a listing backwards
   onto a retired version, and anything written under a further key is
   reported as `remaining` rather than silently skipped.

4. Verify no active reference remains in either database:

   ```sql
   SELECT key_version,
          count(*) FILTER (WHERE removed_at IS NULL) AS active,
          count(*) FILTER (WHERE removed_at IS NOT NULL) AS closed
   FROM undeliverable_recipients
   GROUP BY key_version
   ORDER BY key_version;
   ```

   Run it against the Production and Sandbox databases. The dry-run output
   above is the same check through the CLI. Record the UTC time the last
   reference to each old key ended.

5. After any rollback, repeat the re-key and this verification: a row
   written under the new current key during the failed rollout stays
   readable only while that key is retained.
6. Retire a non-compromised key only when no active or closed row references
   it in either database **and** 365 days have passed since the last
   reference ended, covering PostgreSQL backups (#365, #876). A restored
   backup needs the referenced keys back. Recheck both databases
   immediately before removal; any new reference restarts the clock.

If a key is permanently lost, restore it first. Only if that is impossible,
capture the active listing IDs under the lost version first, in each
database. Only rows under the lost key version are removed; listings under
retained keys stay blocked.

```sql
SELECT id, key_version
FROM undeliverable_recipients
WHERE removed_at IS NULL AND key_version = '<lost-version>'
ORDER BY key_version, id;
```

Run it against the Production (`aihub`) and Sandbox (`aihub_sandbox`)
databases before removing anything. Then remove each affected active
listing by ID with a recorded reason, once per tier:

```sh
sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
  exec -T "${production_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
  scripts/cli/cli.mjs email:undeliverable:remove --target production \
  --id <urc_id> --reason "key lost; listing removed to restore dispatch"
sudo -n docker compose --env-file .env.production -f docker-compose.production.yml \
  --profile sandbox exec -T "${sandbox_service:?}" node scripts/runtime/runtime-entrypoint.mjs \
  scripts/cli/cli.mjs email:undeliverable:remove --target sandbox \
  --id <urc_id> --reason "key lost; listing removed to restore dispatch"
```

There is no bulk removal, and removal needs no decryption. Addresses removed
this way can be mailed again until a new bounce or complaint lists them.

## Authentication recipient counters

The authentication email ceiling in [ADR-0096](../adr/0096-authentication-rate-limits-by-caller-and-address.md)
uses `auth_email_recipient_rate_limits`. It stores a versioned HMAC, a fixed
24-hour window, and a count capped at nine; it does not store the recipient
address. The HMAC key is derived from the Vault-provided Email Outbox keyring.
Expired rows are removed at startup and hourly, so physical deletion can lag
the 24-hour expiry by up to one hour. The table is included in Postgres dumps.

Keyring retention is enforced (#1130): an instance whose keyring drops a
version with counters still inside its window refuses to start, logging
`email outbox keyring no longer retains key versions with live
authentication-email recipient windows` with each dropped version and the time
its windows expire. When the counter table cannot be read at boot - the
image-boot contract starts without a database - the gate defers instead: it
logs `email outbox keyring gate not passed` once and holds every pass until a
tick reads the table and the gate passes, so a premature prune can never
silently reset a recipient's ceiling either way. Rotation steps live in
[vault-runtime-secrets.md](vault-runtime-secrets.md).

The scheduler's startup and hourly database checks add a bounded
`failure_class` to `email_outbox_key_version_check_failed`,
`email_outbox_keyring_gate_not_passed`, and
`authentication_email_recipient_counter_cleanup_failed`:

- `database_unavailable`: Postgres could not be reached or stopped answering;
  check database availability and connection-pool readiness.
- `database_timeout`: a statement or lock timed out; inspect database load and
  lock contention.
- `database_error`: Postgres answered but rejected the query; check schema,
  permissions, and the deployed migration state.
- `unknown`: the failure did not match a known Postgres condition.

These events never include exception messages or SQL. A live-retired-key
retention error still refuses startup and is not reported as a database outage.

To check active versions or overdue cleanup without reading fingerprints:

```sql
SELECT key_version, count(*) AS active_rows
FROM auth_email_recipient_rate_limits
WHERE expires_at > now()
GROUP BY key_version;

SELECT count(*) AS expired_rows
FROM auth_email_recipient_rate_limits
WHERE expires_at <= now();
```

Keep old Email Outbox key versions until the queue query in
[vault-runtime-secrets.md](vault-runtime-secrets.md) shows no queued ciphertext
uses them and their recipient counters have expired and been removed.

## Daily email budget

Production and Sandbox reserve from the same durable row in the Production
database through a dedicated least-privilege PostgreSQL login. Set the identical
AIHUB_EMAIL_DAILY_SEND_BUDGET in both deployments. Provision
email_send_budget_url in both Vault database bundles with a URL to that shared
database; the login needs only SELECT, INSERT, and UPDATE on
email_daily_send_budgets. Keep this URL separate from each environment's outbox
database URL. The migration creates the table in both app databases, but only
the shared Production database receives reservations.

The reservation count resets at midnight UTC. Each provider attempt reserves
one slot before handoff and failures count conservatively. With a budget of 80,
invitations and Organization notices stop at 64 total reservations, the shared
budget is 72, and eight slots are reserved for password reset. Reset mail can
also use available shared slots. Over-budget requests stay queued until the
daily reset or until their credential expires and the poller cancels them.
The reserve is guaranteed starting the first full UTC day after both
deployments run the new poller. A rollback to an older poller can spend the
reserve until the deployments align again and a new UTC day starts.

Resend's [published Free plan](https://resend.com/pricing) currently lists
100 emails per day and 3,000 per month. On 2026-10-22, the authenticated
Production Resend credential returned those daily and monthly limits from the
[Account Usage API](https://resend.com/changelog/account-usage-api). The
selected budget of 80 leaves 20% daily headroom and stays below the monthly
limit over 31 days. Before production rollout, check
`emails.daily.limit` and `emails.monthly.limit` for the account, record the
values and date below, and set the same cap in both deployments below the
verified daily and monthly limits. Do not enable dispatch with a pending
account check.

| Resend account daily limit | Resend account monthly limit | Selected daily budget                | Checked on |
| -------------------------- | ---------------------------- | ------------------------------------ | ---------- |
| 100                        | 3,000                        | 80 (at most 2,480 in a 31-day month) | 2026-10-22 |

`AIHUBEmailDailySendBudgetNearLimit` warns at 80% of the total daily budget.
`AIHUBEmailDailySharedBudgetExhaustedEarly` warns when the shared budget is
full before 12:00 UTC, when verification email must wait for new capacity.
`aihub_email_daily_send_budget` reports the day's total reservations and cap.
`aihub_email_daily_send_budget_share` reports the same measures for `shared`
and `password_reset_reserve`. Once the reserve fills, any further reset
reservations count toward the shared budget.

## Logical WAL consumer

The queued request row remains the durable delivery record. The production
dispatch trigger is a transactional `pg_logical_emit_message` consumed from
the `aihub_email_delivery` logical slot with `pgoutput`. The slot acknowledges
a transaction only after its request reaches a durable terminal state. A row
that is still queued for a retry keeps its WAL commit unacknowledged. Restart
replays that work; the request ID, database lease, and stable Resend idempotency
key suppress duplicates within Resend's 24-hour idempotency retention. An
ambiguous outcome replayed after that window may duplicate a send; see the
provider idempotency limit above and ADR-0122.

### Scheduling bound and password-reset handoff latency

The consumer keeps at most 500 requests pending. Invitations and API-key
notices hold at most 450 of those positions. The last position is reserved
for password reset when verification or security notice retries fill the other
positions. Each batch
is claimed from every pending ID, ranked by kind priority, FIFO, and
invitation fair share (ADR-0153 amendment for #2005). Startup reconciliation
fills free positions in the same priority order and lets invitation groups take
turns, so one Organization's backlog does not crowd out another's. If 450 routine requests
are pending, a routine WAL message waits for a free routine position. Queued
reset, verification, and MFA rows can still take their available positions
while it waits. When verification fills its positions, reconciliation can
dispatch a reset committed behind the blocked WAL message.

A WAL message whose kind only a newer release knows is skipped. It stays queued
and unattempted, and it does not hold its commit's acknowledgement.
`aihub_email_outbox_unsupported_kind_total` counts each skip, and the
`email_outbox_unsupported_kind` warning names the kind once per process. During
a rolling deployment this is expected until the newer release starts and its
startup reconciliation dispatches the row. If it keeps rising after every
replica runs the newer release, a writer is ahead of the reader rollout
(ADR-0128).

### Liveness during admission backpressure (#2171)

Each replication connection owns a standby-status schedule that starts with
its subscription, so staying alive does not depend on a blocked data handler
finishing. The schedule repeats the connection's confirmed safe contiguous
position: it starts from the slot's `confirmed_flush_lsn` and advances only
after completion feedback for a fully durable commit prefix. Receiving later
WAL never advances it, and no acknowledgement ever names a latest-received
position.

The interval comes from the effective `wal_sender_timeout` read on every new
replication connection, before streaming starts. A positive timeout of at
least three seconds uses one third of it, capped at ten seconds; a disabled
timeout (`0`) uses ten seconds without changing the setting. An unreadable
timeout, or a positive one below three seconds, refuses to stream: the
consumer logs `email_outbox_wal_connection_failed` and retries on the normal
five-second reconnect loop. Keep `wal_sender_timeout` at `0` or at least
three seconds in any deployment running this consumer.

A heartbeat or completion acknowledgement that throws or returns `false` ends
that connection and lets the same five-second loop replace it; pending
dispatches and request retry timers are preserved and replayed from the
safe position. Lowering `wal_sender_timeout` while a connection is live can
disconnect it before the reconnect reads the new value, so lower it together
with a consumer restart. Liveness also assumes a functioning event loop and
transport: a process stall longer than the timeout still disconnects.

An active connection is not dispatch progress. Keeping the slot's consumer
alive does not release WAL retained by unfinished requests; the queue-age and
retained-byte signals above still describe delivery progress.

### Replication setup timeouts (#2378)

The direct replication client gives TCP/TLS/startup/authentication up to three
seconds to connect. After connecting, the query that reads `wal_sender_timeout`
before `START_REPLICATION` has its own three-second query timeout; it does not
change timeouts for the streaming session. Either setup failure closes that
client before the existing five-second reconnect delay, and the consumer logs
`email_outbox_wal_connection_failed`.

Every successful stream reads the slot's current `confirmed_flush_lsn` and
runs startup reconciliation before processing streamed messages. A queued row
may therefore be found by both reconciliation and replay. The durable row
lease and stable Resend idempotency key keep the handoff duplicate-safe. If
both setup stages use nearly all of their deadlines, the next attempt starts about
11 seconds after the failed attempt began, plus timer and scheduler overhead.
This is a retry-start bound, not a guarantee that the provider handoff finishes
within 11 seconds; the 12-second handoff alert above remains an observed p95
signal.

### Multiple instances and failover (#1948)

`aihub_email_outbox_wal_consumer_state{state}` is a one-hot state for each
application instance. `active` means this process owns the replication slot.
`standby` means PostgreSQL rejected its subscription with SQLSTATE `55006`
because another process owns the slot. A standby stays ready and serves HTTP.
It retries on the existing five-second reconnect loop and takes over after the
active process stops. Leave a healthy standby running.

`cannot_consume` means the latest connection attempt failed for a reason other
than an occupied slot. This includes a missing publication, missing
`REPLICATION` grant, wrong direct URL, and database connectivity failures. The
process logs `email_outbox_wal_connection_failed` with `state="cannot_consume"`
once when it enters this state. Check the direct database URL, replication
grant, publication, and database availability. The same failed retry does not
emit another line. A successful subscription changes the state to `active`.

`starting` covers initial connection setup. `disabled` means the process has no WAL
consumer configured and uses the development polling path. The state log is
`email_outbox_wal_consumer_state_changed` for transitions to `starting`,
`active`, `standby`, or `disabled`. During normal multi-instance operation,
expect one `active` process and any additional consumers in `standby`. Check
the per-instance state metric together with
`aihub_email_outbox_wal_slot_active` and the queue gauges. Slot ownership alone
does not prove that queued email is draining.

#### Password-reset handoff latency

`aihub_email_outbox_first_handoff_seconds{kind}` records one sample per
request, for the first attempt the provider answered (any status confirms
receipt), measured from the row's `created_at` to the start of that call. A
transport failure leaves receipt unknown and adds no sample; the next answered
attempt is measured instead, which overstates latency rather than hiding it. `first_provider_handoff_at`
on the row deduplicates the sample, so retries add none. `AIHUBEmailPasswordResetHandoffSlow` fires when more than
5% of password-reset samples in 5 minutes exceeded 12 seconds (p95 above 12s),
with at least ten samples, for 5 minutes. A queue that stops sending produces
no samples; `AIHUBEmailOutboxQueueAgeAboveBound` covers that case.

When it fires, check `EmailOutboxWalSlotUnavailable`, the queued count and
oldest age by kind, `aihub_email_outbox_unsupported_kind_total`, the provider
outage circuit, and the shared send-rate limiter.

### PostgreSQL and Vault setup

On AIHUB's own PostgreSQL (`aihub-postgres`, ADR-0246) these settings are
Compose `command` flags on the service — `wal_level=logical`,
`max_replication_slots=10`, `max_wal_senders=10`,
`max_slot_wal_keep_size=1GB` — so a fresh instance starts with them and no
`ALTER SYSTEM` step is needed. On an older externally managed instance the
equivalent is:

```sql
ALTER SYSTEM SET wal_level = 'logical';
ALTER SYSTEM SET max_replication_slots = '10';
ALTER SYSTEM SET max_wal_senders = '10';
ALTER SYSTEM SET max_slot_wal_keep_size = '1GB';
```

`wal_level`, `max_replication_slots`, and `max_wal_senders` require a PostgreSQL
restart. Keep the 1 GiB slot cap aligned with the alert thresholds below.
Create one direct PostgreSQL login per database with `LOGIN REPLICATION`,
`CONNECT`, and permission to read replication slot health (`pg_monitor`). Put
its URL in the Vault database bundle as `email_wal_url` or
`sandbox_email_wal_url`. Vault Agent renders those values into the standalone
`email-wal-secrets.json`; keeping them outside `connection-secrets.json` lets
N-1 images ignore the new credentials. The app reads the selected URL as
`AIHUB_EMAIL_WAL_DATABASE_URL` and connects directly, bypassing PgBouncer.
Do not use a shared Production WAL URL for Sandbox.

Create an empty publication and a database-scope-specific slot after settings
are active. Production and Sandbox share the one `aihub-postgres` instance
in separate databases, so slot names must differ even though the databases do:
slots do not transfer with a dump, so at the ADR-0246 cutover each slot is
created fresh on the new instance (as its owner role):

```sql
CREATE PUBLICATION aihub_email_delivery;
SELECT *
FROM pg_create_logical_replication_slot('<scope>_email_delivery', 'pgoutput');
```

Use `aihub_email_delivery` for Production and
`aihub_sandbox_email_delivery` for Sandbox.

The publication has no table members; `messages=true` streams logical
messages. Keep the publication and slot on the same database as
`email_delivery_requests`. The application does not create, advance, or drop
the slot automatically.

### Rollout and normal restart

1. Apply PostgreSQL settings and restart the database. Create the replication
   login, Vault URLs, publication, and slot.
2. Deploy the application. The active slot consumer reconciles queued rows once
   when its replication connection starts, covering requests committed before
   the slot existed. After that startup reconciliation, committed WAL messages
   drive Production and Sandbox dispatch; there is no periodic queued-row claim.
   Development without `AIHUB_EMAIL_WAL_DATABASE_URL` keeps polling dispatch so
   local email delivery continues to work.
3. Check `aihub_email_outbox_wal_health_read_failed = 0`,
   `aihub_email_outbox_wal_slot_present = 1`,
   `aihub_email_outbox_wal_slot_active = 1`, and that
   `aihub_email_outbox_wal_retained_bytes` stays below 805,306,368 bytes. Check
   that exactly one process reports consumer state `active`, other processes
   report `standby`, `aihub_email_outbox_queued` drains, and no
   `EmailOutboxWalSlotUnavailable` alert fires.
4. On a normal app restart, keep the existing slot. The confirmed LSN replays
   messages without a durable terminal outcome. Never manually advance the
   confirmed LSN to clear a backlog.

### After a database restore

A restored dump can hold rows that Resend accepted after the dump, or that
carry tokens the post-restore reset has invalidated. Before any poller starts,
run the recovery from the restore checklist (#2436), then record the
`email-restore-recover` step.

```sh
./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
  scripts/cli/cli.mjs email:restore-recover --actor <you> \
  --target production --restore-point <Restore point ISO>
```

Use `ops-evidence-sandbox` and `--target sandbox` for Sandbox. The command is
a dry run; add `--apply true` to write. It refuses to run, dry run included,
unless the restore fence holds and `--restore-point` matches its marker.

Each queued row takes the first rule that matches
([ADR-0264](../adr/0264-a-restored-email-outbox-is-resolved-before-dispatch-resumes.md)):

1. Created at or after the fence time: left alone, because a recovery step
   created it.
2. Holds a Provider Message ID: left alone. The provider accepted it, and the
   poller records that without sending.
3. Token-bearing (`verification_email`, `password_reset_email`,
   `organization_invite_email`): cancelled with `restore_token_invalidated`,
   because #2437 invalidates its token. The user or an admin restarts the flow.
4. The Restore point is 20 hours old or older: cancelled with
   `restore_idempotency_expired`.
5. Its payload key version is missing: the apply writes nothing and names the
   version. Restore the key to Vault and run the command again. If the key is
   lost, add `--discard-missing-key true` to cancel those rows with
   `restore_key_unavailable` and erase their ciphertext.
6. Any other row stays `queued` and is sent after the lift. Resend's
   idempotency key suppresses it if it was already accepted.

The output prints `safe_until`, the end of Resend's 24-hour key retention. If
the Restore point has passed 20 hours when you are ready to lift, run the
command again first; repeating it is safe.

The output lists the counts, the actor, the Restore point, `safe_until`, the
missing key versions when any, and every cancelled row id with its reason. The
`cancellations` list is the plan unless `"written"` is true; `cancelled` counts
the rows actually cancelled and `planned_cancellations` counts the plan. The
`aihub_email_delivery_cancelled_timestamp_seconds{kind,reason}` gauge shows the
latest cancellation for each reason, not a count. Suppression state is not
reconciled. Keep every poller stopped until the recovery and the rest of the
reopen checklist are complete.

### Inactive, missing, or lost slot

The `EmailOutboxWalHealthReadFailed` alert fires when the app cannot read slot
health for one minute; check the direct database connection and `pg_monitor`
permission. The `EmailOutboxWalSlotUnavailable` alert fires when the slot is absent, lost,
unreserved, or has no active consumer. The WAL retention alert fires below 256
MiB of safe space or above 768 MiB retained. Act before the 1 GiB cap is
reached; PostgreSQL can invalidate a slot whose required WAL was removed.

1. Check the direct connection URL, the replication role, `wal_level`, and the
   active replication connection. Use `pg_replication_slots` to inspect
   `active`, `wal_status`, `restart_lsn`, `confirmed_flush_lsn`, and
   `safe_wal_size`.
2. If the same valid slot exists, restore the consumer and let it replay. Do not
   drop or advance it.
3. If PostgreSQL reports the slot as `lost`, or the slot is missing, preserve
   the `email_delivery_requests` table and confirm the application is still
   emitting transactional messages. Recreate the empty publication if needed,
   drop only the invalid slot, then create a fresh `pgoutput` slot with the SQL
   above. When the consumer connects, its startup reconciliation dispatches all
   still-queued rows; newly committed requests are also present in the new
   slot. Leases and the stable provider idempotency key protect requests whose
   prior provider outcome was uncertain.
4. Verify the new slot is active, the queued-row gauge is falling, and retained
   WAL is below the warning threshold before closing the incident.

Do not delete queued rows, change their status, run
`pg_replication_slot_advance`, or raise the WAL cap as a substitute for
restoring the consumer. Keep the cap finite so an outage cannot consume the
whole PostgreSQL volume.

## What never appears in a signal

The dispatch path cannot emit an email address, a token, a message body, a raw
request body, or a raw provider response. This is structural rather than a matter
of care at each call site:

- **The WAL message carries only the opaque request ID** under a fixed prefix.
  The repository spec pins the complete transactional message and the database
  integration spec checks its committed contents, so email data cannot be added
  to the dispatch signal unnoticed.
- **The counter has one bounded label**, `kind`, whose five values are fixed in
  `src/common/observability/metrics/metrics.ts`. A recipient cannot become a series.
- **`last_error_code` and `cancel_reason` are CHECK-constrained** to
  `^[a-z0-9_]{1,64}$` in `prisma/migrations/0027_email_delivery_requests/migration.sql`.
  Free-text provider output cannot be stored even by mistake.
- **The provider error is never propagated.** `errorCodeOf` in the poller maps
  every provider failure to one of the two codes; the original error stays in the
  provider adapter's scope.
- **The payload is erased at every terminal state**, so it is not available to be
  logged even later.

A provider SDK error typically echoes the recipient, the token, and a slice of
the submitted body. Tests assert that none of it reaches the event, the metric
exposition, or the row.
