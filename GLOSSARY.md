# AIHUB

AIHUB is a B2B multi-tenant AI API Gateway and identity broker. An Organization
authenticates to AIHUB, AIHUB enforces its policy and metering, then dispatches a
typed operation to a private AI service. This glossary covers structural and
stable integration terms; `CONTEXT.md` records current behavior and accepted
designs that are pending implementation.

## Language

**Deploy identity**:
The SSH identity used by continuous deployment to release AIHUB. It can update
AIHUB workloads but is not trusted with host-root authority; host maintenance
and shared-host configuration remain operator responsibilities.
_Avoid_: root deploy account

**Wrapping token**:
A short-lived Vault bearer token that authorizes one response unwrap. It protects
the delivery of a **Secret ID** and is separate from the **Operator token**.
_Avoid_: unwrap credential, Secret ID

**Secret ID**:
The durable per-Agent factor used with a role ID for Vault AppRole login. It is
kept in the deployment secret channel and is distinct from a **Wrapping token**.
_Avoid_: response-wrapping token, operator credential

**Operator token**:
The Vault credential held by an operator session while provisioning runtime
secrets. It authorizes provisioning commands and is distinct from a **Secret ID**.
_Avoid_: Agent token, wrapping token

**Web Session client secret**:
A static credential a Customer Web BFF sends on Web Session routes to prove its
Runtime tier to AIHUB. Each Runtime tier has its own value. It is separate from
the browser's **Web Session**, the User Access JWT and the Vault **Secret ID**.
_Avoid_: browser session secret, Web Session token

**Business module**:
A capability area of the application under `src/modules`: auth, avatar,
content-proxy, gateway, idempotency, identity, metering, persistence, secrets,
speaking, uploads, or writing. A module owns its use cases, vocabulary, and
adapters, and is meant to change without its neighbours changing.
_Avoid_: service, package, bounded context

**Module public seam**:
What one business module exposes for another to use (ADR-0106, which supersedes
ADR-0066): its module composition root, its `application/**.port.ts` contracts,
a shared Fastify request primitive that declares `module 'fastify'`, a symbol
its Nest module publishes through `exports:`, an explicit `public/` facade, or
a Nest decorator. Plain TypeScript APIs — functions, constants, and types that
are not providers — travel through the `public/` facade. A Nest decorator is a
seam too: `GradedRequest` and `RequireOperation` are composed across modules by
applying them, not by resolving them, so no `exports:` array can ever list
them. A dependency-cruiser rule recognises a seam by file path, so it exempts a
whole file rather than one symbol within it. Certain high-volume edges are
pinned to a narrower subset of this set (ADR-0156). Anything a module keeps to
itself is its internals.
_Avoid_: public API, exported surface, barrel

**Dependency seam**:
One AIHUB consumer or policy boundary that uses a dependency and has its own
degraded behavior. A dependency can serve several seams, such as Redis-backed
rate limiting, quota admission, and concurrency admission.
_Avoid_: dependency row

**Module internals**:
A file inside another business module that is not part of that module's public
seam. Importing one couples two modules that should be able to change apart.
_Avoid_: private file, implementation

**Public API Major Version**:
A versioned generation of the whole Public API Contract, covering dispatch
operations and non-dispatch Public API Routes. Compatible changes stay within
the current major; a breaking contract change requires a new major.
_Avoid_: package version, endpoint version

**API Compatibility Window**:
The transition period after a successor major is released during which the
preceding major remains supported. AIHUB sets a minimum of 12 months, publishes
the sunset date, and requires an explicit decision to extend it.
_Avoid_: rollback window

**Public API Contract Version**:
The SemVer identifier of a released Public API Contract, independent of the
backend package version. Its major number matches the Public API Major Version.
_Avoid_: package version

**Major successor**:
The later Public API Major Version that replaces an earlier major after its
compatibility window. It identifies a version family, not a replacement for
every route in that family.
_Avoid_: route successor

**Route successor**:
The concrete Public API operation or route that a client can use to replace one
route during a major migration. A major may have a successor while one of its
routes still has no route successor and therefore needs an explicit retirement
decision.
_Avoid_: successor documentation, major successor

**Validation Diagnostic**:
The path-and-reason evidence AIHUB may include with an `INVALID_REQUEST` response
for an authenticated caller. It is separate from the public error code and
message and must not expose raw request content or internal failure data.
_Avoid_: raw validation error, stack trace

**Unexpected Fault Record**:
A grouped, privacy-safe record of an unexpected exception in AIHUB's own code,
held by the configured error-tracking destination. It carries the exception
class and stack frames, the route template, the request ID, the runtime tier,
the request environment, and the deployed commit. It never carries exception
message or cause text, request or response content, credentials, or personal
identifiers. A downstream fault is not an Unexpected Fault Record, and neither
is a handled AppError whose code is not `INTERNAL_ERROR`.
_Avoid_: error log, Sentry event

**Shared presentation primitive**:
A presentation file that declares `module 'fastify'` to extend the request type
every module already agrees on, such as the accessor for `aihubAuth` or the
evidence attached at `aihubMetering`. Being shared is a property the file
declares, never a label someone assigns to it.
_Avoid_: common helper, cross-cutting utility

**Graded-request chain**:
The declared order in which a graded request authenticates, resolves the
End-User ID, applies rate limits, checks quota, and takes a concurrency slot
(ADR-0057). The order is observable behaviour, because it decides whether a
caller receives `RATE_LIMITED` or `QUOTA_EXCEEDED`.
_Avoid_: middleware stack, guard chain, request pipeline

**Operation Suspension**:
An Operator decision to pause model calls for one catalogued operation in an
Environment. Synchronous and queued work for that operation share the same
decision.
_Avoid_: kill switch, feature flag

**Graded admission**:
The single decision on a graded request that applies the Organization rate
limit, then the Organization retry budget, then the monthly quota, in the order
[ADR-0057](docs/adr/0057-graded-request-order-is-a-declared-contract.md)
declares. It is distinct from Request admission and Organization admission; the
Concurrency permit is a separate step after it.
_Avoid_: gateway check, quota check

**Organization rate limit**:
The commercial request allowance configured as `rate_limit_rpm`, enforced once
per **Organization** across its API keys and graded and standalone ingress.
Every request uses the same fixed 60-second window, shared across application
instances. The separate Sandbox API-key rate cap remains an additional
protection and does not multiply this allowance.
_Avoid_: API-key commercial rate limit, per-key allowance, rolling 60-second allowance

**Sandbox API-key rate cap**:
The separate 5-RPM ceiling for each Sandbox **API key**, enforced in addition
to its **Organization rate limit**. It preserves Sandbox protection without
granting another commercial RPM allowance.
_Avoid_: Organization rate limit, Production API-key rate limit

**Bearer Request Rate Limit**:
The maximum number of authenticated requests one AIHUB User Account may send
across the Bearer boundary in a time window, whatever Organization they name.
An authenticated request normally counts, including one later denied or
replayed; a token already known to be revoked is refused before it can spend.
A request whose User Access JWT is not accepted has no User Account and is not
counted. It is separate from the Organization rate limit in Graded admission and
from act-specific limits such as the Organization Invitation Send Limit.
_Avoid_: per-user rate limit, account quota

**Job quota reservation**:
One accepted Speaking grading job that occupies a unit of its Organization's
monthly request quota until metering has accounted for it. It is independent
of the Concurrency permit held during dispatch.
_Avoid_: dispatch reservation, in-flight request

**Sandbox dispatch reservation**:
The durable claim of one unit of an Organization's Sandbox dispatch allowance
for one accepted submit. It is spent when the request reaches the dispatch
boundary, even when the downstream call later fails.
_Avoid_: job quota reservation, quota counter

**In-flight jobs**:
Speaking grading jobs whose job quota reservation is still active: queued,
running, or succeeded before the metering handoff.
_Avoid_: Concurrency permit, HTTP stream

**Speaking job backlog**:
The Speaking grading jobs accepted in one **Environment** that are waiting to
start or are still being processed. Completed jobs are outside the backlog
even while a **Job quota reservation** remains active.
_Avoid_: In-flight jobs, monthly quota usage, Concurrency permit

**Concurrency permit**:
The right for one execution of graded work to occupy one of its Organization's
in-flight dispatch slots until settlement, acquired after Graded admission.
A permit controls admission; metering records usage, and a **Job quota
reservation** reserves monthly quota.
_Avoid_: job quota reservation, in-flight jobs

**Speaking Fair Claim**:
The way a Speaking worker picks the next queued grading job: among
Organizations in the same Environment, the one with the fewest running jobs
goes first, then the oldest job. This differs from taking the job named in a
queue message, which only signals that work may be waiting.
_Avoid_: fair share (AI Service Dispatch Fair Share), claim by message

**AI Service Dispatch Fair Share**:
The portion of one AI service's dispatch capacity that a single Organization
may occupy while other Organizations are waiting for it. It is separate from
the Organization's own **Concurrency permit** ceiling, which applies whether or
not anyone else is waiting.
_Avoid_: ingress queue, tenant tier, Email Dispatch Fair Share

**Dispatch demand episode**:
An occurrence of eligible AI Service demand held back by **AI Service Dispatch
Fair Share**, including demand whose permitted wait ended before capacity became
available. It is evidence for capacity recovery, not a right to resume the
original dispatch.
_Avoid_: queued request, retry allowance

**Origin dispatch limit**:
The process-local adaptive capacity for dispatching to one AI service
origin: at least 2 and at most 20 concurrent dispatches, whatever the
Organization or Environment (ADR-0185, ADR-0255).
_Avoid_: downstream connection count, Organization slot ceiling

**Organization slot ceiling**:
The most of an **Origin dispatch limit** one Organization may hold while
other Organizations are waiting for it, set by **AI Service Dispatch Fair
Share** from the current limit.
_Avoid_: Concurrency permit, Organization share

**Monthly quota**:
The Organization's billable usage allowance for a calendar month. Graded
admission compares against it without spending it; metering records against
it only for completed billable work.
_Avoid_: rate limit, rate window

**Shared-capacity refusal**:
A fast, retryable refusal made before any downstream call when shared
capacity is unavailable within its bounded wait. It spends no **Monthly
quota**.
_Avoid_: shedding, timeout

**Process pressure**:
The local Node.js process's own strain, measured independently of request
load: event-loop delay and heap use against thresholds calibrated from
capacity evidence. It is not downstream saturation, which the shedding
governor already watches.
_Avoid_: load average, memory usage (unqualified), CPU pressure

**Process-pressure refusal**:
A **Shared-capacity refusal** decided from **Process pressure** alone, before
expensive dispatch work. It is a `503 SERVICE_OVERLOADED` with
`Retry-After`, applied only to best-effort work: health probes, metrics and
critical auth routes stay usable.
_Avoid_: shedding (the governor's downstream-driven tiers), OOM protection

**Capacity refusal kind**:
The bounded reason label of a **Shared-capacity refusal** on `/metrics`:
`concurrency`, `rate_limit`, `fair_share`, `shedding`, `process_pressure`,
`jwks_resolver_full`, `object_storage_bulkhead`, or `redis_unavailable`.
It never carries an Organization ID.
_Avoid_: refusal reason (free text), tenant label

**Process-pressure signal**:
One measured input to a **Process-pressure refusal** (`event_loop` or
`heap`), each with its own enter and exit threshold. A signal is active
between its enter threshold and its exit threshold after a hold period, so
a single spike cannot refuse traffic and a single dip cannot restore it.
_Avoid_: metric (the scrape-reset histogram is not the pressure state)

**Organization retry budget**:
The Organization-wide allowance for same-key repeats of operations that
support idempotency, shared by its API keys and distinct from monthly quota. It
is a rolling 60-second allowance of at most 10% of first attempts, with a
minimum of one repeat per Organization.
_Avoid_: per-key retry limit

**Request ID**:
An AIHUB-generated identifier for one HTTP request. The same value connects
the application's completion event, the response, and the proxy access record.
_Avoid_: caller-supplied request ID

**Observability context boundary**:
The only scopes where request context may be carried implicitly: OpenTelemetry
trace context and request-log bindings. Business logic receives organization
identity, request ID, and other request context explicitly.
_Avoid_: tracing boundary when it excludes log bindings, implicit context store

**AIHUB response deadline**:
The maximum time from request receipt that AIHUB gives a synchronous caller to
receive its response. It does not end required-idempotency Writing work that is
still running in the background.
_Avoid_: downstream work deadline

**Dispatch work deadline**:
The latest time AIHUB permits one outbound AI Service call to keep running. It
is sent as the remaining milliseconds in `x-request-deadline`; required-
idempotency Writing uses its separate hard work deadline after the response
deadline expires.
_Avoid_: caller response timeout

**Observed caller IP**:
The network address AIHUB observes for the API caller through its ingress trust
boundary. When the caller is a backend, this identifies that backend's network
egress, with the observation source recorded explicitly.
_Avoid_: end-user IP, BFF-forwarded visitor IP

**BFF-forwarded visitor IP**:
The visitor network address the authenticated Customer Web BFF reports for a
request. Its provenance is the BFF's observation and forwarding chain.
_Avoid_: Observed caller IP, independently verified visitor IP

**Customer-attested end-user IP**:
An end-user network address attested to by a specific **Organization**. A
verified signature establishes which Organization made the statement, while
the address remains that Organization's claim.
_Avoid_: Observed caller IP, independently verified end-user IP

**Authentication caller group**:
The source network addresses treated as one caller for authentication request
budgets. It is a protection boundary, not an **AIHUB User Account** or proof
that requests belong to one person.

**Origin host**:
The machine that serves AIHUB directly, as opposed to any edge provider placed
in front of it.
_Avoid_: origin server, backend host

**Many-source flood**:
Traffic from many network addresses, each within its own per-address limits,
that together exceed what the **Origin host** can serve. A flood from one
**Authentication caller group** is not a many-source flood.
_Avoid_: DDoS (as a synonym), distributed attack

**Caller-and-address budget**:
An allowance for one **Authentication caller group** making requests concerning
one email address. Different caller groups have independent allowances.
_Avoid_: email-only caller key

**Authentication email ceiling**:
A shared maximum for queued verification and password-recovery emails to one
email address in a 24-hour window, across registration, verification resend, and
password recovery.
_Avoid_: per-route email cap

**Email Send Rate Cap**:
The maximum aggregate request rate AIHUB permits for sends to one email-provider
account, shared across every AIHUB instance using that account.

**Email Provider Outage**:
A period when the Resend account cannot accept delivery requests because of
provider rate limiting, service failure, timeout, or connection failure. A
message-specific rejection and a credential configuration problem are separate
conditions.

**Email Daily Send Budget**:
A maximum number of outbound email attempts AIHUB may reserve per UTC calendar
day across all deployments using one provider account. Organization Invitations
may use only a configured share, preserving capacity for verification,
password-reset, and MFA email; every attempt counts, including provider failures.
_Avoid_: Email Send Rate Cap, which limits attempts over a shorter time interval.

**Email Provider Acceptance**:
The email provider's confirmation that it accepted an **Email Delivery Request**
for sending. It does not establish delivery to the recipient's inbox.
_Avoid_: email delivered, inbox delivery, send success without qualification.

**Refund Intent**:
Durable evidence that one identified email attempt reservation ought to be
refunded. It is separate from the attempt counter and from the provider capacity
already charged for the call.
_Avoid_: refund completed, delivery failure.

**Reservation Generation**:
The monotonically increasing identity of an Email Delivery Request's successful
attempt reservations. It distinguishes one reservation from later attempts on
the same request.
_Avoid_: attempt number, which can be refunded and reused.

**Refund State**:
The operational interpretation of persisted attempt reservation evidence. It
distinguishes a classified refundable response, a committed refund, an
unresolved refund, and a settled terminal outcome.
_Avoid_: delivery status, which describes the outbox lifecycle.

**Unknown Email Outcome**:
An unresolved **Email Delivery Request** outcome after a possible provider
handoff. It establishes neither provider rejection nor non-delivery.
_Avoid_: confirmed send failure, provider rejection.

**Provider Message ID**:
An opaque identifier assigned by an external email provider to one accepted
email message. AIHUB may retain it on the corresponding **Email Delivery
Request** for operational correlation; it is not a customer-facing identifier
and does not identify the recipient or expose message content.
_Avoid_: delivery status, which describes whether the provider or recipient
accepted the message.

**Resend Delivery Event**:
A signed notification from Resend about the delivery state of one email. AIHUB
uses it to maintain the **Undeliverable Recipient List** and to correlate a
provider outcome with an **Email Delivery Request** when a **Provider Message
ID** is available.
_Avoid_: webhook payload, which describes transport rather than the domain
event.

**Webhook Delivery ID**:
The provider-assigned identifier for one attempted delivery of a **Resend
Delivery Event**. AIHUB treats it as the identity of that delivery for
deduplication, so replaying the same delivery cannot apply its effect twice.
_Avoid_: **Provider Message ID**, which identifies the accepted email itself.

**Webhook Silence Window**:
A bounded period in which AIHUB has accepted enough outbound email handoffs but
has received no newly committed valid signed **Resend Delivery Event**. It is
evidence that the provider path may be silent, not evidence that no recipient
events exist.
_Avoid_: idle webhook, zero bounce rate.

**Bounce Rate**:
The share of first `provider_accepted` email handoffs with a newly committed
verified permanent-bounce **Resend Delivery Event** in the same rolling window.
It is evaluated only after the configured minimum handoff and event counts.
_Avoid_: bounced-recipient ratio, unique-address bounce rate.

**Complaint Rate**:
The share of first `provider_accepted` email handoffs with a newly committed
verified complaint **Resend Delivery Event** in the same rolling window. It is
evaluated only after the configured minimum handoff and event counts.
_Avoid_: spam-list ratio, unique-address complaint rate.

**Undeliverable Recipient Removal**:
An operator action that closes one active **Undeliverable Recipient** row with
a reason, request ID, actor source, and removal time. It preserves the closed
audit row and does not erase the address ciphertext immediately.
_Avoid_: delete recipient, unblock address, automatic recovery.

**Email Dispatch Fair Share**:
A maximum share of invitation sends attributable to one Organization or inviter
while other Organizations or inviters have queued invitation sends.
_Avoid_: the Organization Invitation Send Limit, which bounds invitation attempts
when they are created.

**Undeliverable Recipient**:
An email address the provider has reported as a permanent bounce or a spam
complaint, to which AIHUB sends no further email of any kind until an operator
removes it from the **Undeliverable Recipient List**.
_Avoid_: suppressed address, which names the registration response when the
**Authentication email ceiling** is full; blocklisted, bounced address.

**Undeliverable Recipient List**:
The set of **Undeliverable Recipients** for one AIHUB deployment, shared by every
Organization and Environment in it. Only an operator removes an entry.
_Avoid_: suppression list, bounce list.

**Personal-data classification**:
An operational description of what personal data represents, such as a direct
identifier, credential, user content, pseudonymous identifier, or metadata; it
does not make a legal determination.
_Avoid_: legal category

**End-User ID**:
The identifier AIHUB associates with a user's operation and usage record. It is
obtained from either a Signed User Assertion or a Declared User ID, resolves for
metering and downstream `user_id`/`sub`, and is compared exactly as sent, never
case-folded or normalized — one end user must always use the same value.
_Avoid_: API-key owner ID

**Speaking result ownership**:
The relationship that permits an **Organization** and **End-User ID** pair to
read or aggregate a Speaking result in one environment.
_Avoid_: result content, ownership by End-User ID alone

**Speaking result ownership erasure**:
Removal of **Speaking result ownership** for one **Organization** and
**End-User ID** pair across environments. It does not establish deletion of
the provider's result content or other stores' copies.
_Avoid_: complete end-user erasure

**Writing chart erasure**:
Removal of every **Writing Task 1 chart asset** and its upload record for one
**Organization** and **End-User ID** pair from AIHUB's origin storage. It does
not establish removal from public caches or from copies an AI Service fetched.
_Avoid_: chart revocation (an operator takedown of one reported asset),
complete end-user erasure

**AIHUB User Account**:
The person-level account AIHUB manages for user-facing access; it is distinct
from an Organization and its API keys, and may belong to zero or more
Organizations through Organization Membership.
_Avoid_: customer account (ambiguous between a person and an Organization)

<a id="verification-sign-in"></a>

**Verification Sign-in**:
The one-time sign-in a **Verification Token** may authorize for the browser
holding its **Signup Browser Binding**, creating either a **Refresh Session**
or a **Web Session**. It is separate from **Email Verification** and spends the
token's **Verification Sign-in capability**.

<a id="verification-sign-in-capability"></a>

**Verification Sign-in capability**:
The unused permission associated with a **Verification Token** to perform one
**Verification Sign-in**. Acknowledging **Email Verification** alone does not
spend this permission. Only a **Verification Sign-in** spends it; a password
reset, password change, operator disable or restore, or **Account closure**
cancels it.

<a id="email-verification-proof"></a>

**Email Verification Proof**:
The durable evidence that an **AIHUB User Account** accepted a **Verification
Token** for its email, recorded on the account as `email_verified_at`. It is
what makes an account eligible to be `active`: an operator disable preserves
it, and a restore requires it. A status is not proof, because disabling
collapses verified and unverified accounts into the same `disabled` state.
_Avoid_: verified status, email confirmed flag

**Unproven account**:
A `disabled` **AIHUB User Account** that holds no **Email Verification Proof**.
It cannot be restored to `active`; the operator recovery reopens verification
instead, and only accepting a new **Verification Token** makes it provable.
_Avoid_: unverified active account

**Account recovery for verification**:
The operator act that reopens a **disabled** **Unproven account** to
`pending_verification` and queues one new verification email. It is the support
path for an account whose verification history cannot be established, and it is
separate from restore, which returns a proven account to `active`.
_Avoid_: force restore, manual activation

**Account closure**:
The one-way act that ends an **AIHUB User Account**, stops sign-in, and ends
every session. It begins **Account erasure**, which can finish after the account
becomes closed.
_Avoid_: account deletion (the account remains), deactivation (sounds
reversible, like disabling)

**Closed User Account**:
An **AIHUB User Account** that has permanently lost access through **Account
closure**. Its personal data can still be present while **Account erasure** is
incomplete.
_Avoid_: deleted account, inactive account

**Account erasure**:
The removal or anonymization of personal data belonging to a **Closed User
Account**. The account remains as an opaque reference for retained records.

**Durable erasure workflow**:
A resumable operation that coordinates the approved erasure steps for one
**Account closure** or one Organization-scoped End-User erasure. Its progress
and incomplete outcomes remain available until every required step has
completion evidence.
_Avoid_: best-effort deletion, one-shot cleanup

**Forward recovery**:
The recovery of a partially applied cross-store operation by completing its
remaining required effects. It does not restore an effect that has already
been applied; a compensating action is a separate approved business operation.
_Avoid_: rollback recovery

**Completion evidence**:
Durable proof that one required erasure effect was applied, or that the target
was already absent under the effect's repeatability contract. A request being
sent or acknowledged without that proof is not completion evidence.
_Avoid_: dispatch acknowledgement

**Unresolved outcome**:
A state in which an external effect may have happened but AIHUB lacks enough
evidence to decide whether it completed. An unresolved outcome remains visible
and blocks reporting the enclosing erasure as complete.
_Avoid_: transient failure, assumed success

**Compensating action**:
An explicitly approved business operation that counteracts a prior effect when
the domain supports that operation. It must be safe for an absent, completed,
or uncertain prior effect and remain recoverable if its own execution fails.
_Avoid_: automatic rollback

**Workflow abandonment**:
The recorded decision to stop automatic recovery for a **Durable erasure
workflow** while required work remains incomplete. Abandonment preserves the
workflow's evidence and does not report complete erasure.
_Avoid_: successful cancellation

**Erasure admission fence**:
A durable coordination rule that prevents new work for the subject covered by
a **Durable erasure workflow** while accepted work drains and required erasure
steps run. It is scoped to the Organization and subject, and its takeover or
release is itself subject to the workflow's ownership rules.
_Avoid_: permanent ban, account deletion lock

**Logical operation identity**:
The stable identity of one intended business effect across attempts, worker
restarts, late responses, and recovery. It is distinct from a transport
request ID and must remain unchanged when an effect is retried or queried.
_Avoid_: attempt ID, HTTP request ID

**Audit redaction**:
The removal of permitted identifying values from an Organization Audit Event.
The event remains evidence of the action, its actor, and when it happened.

**Avatar erasure**:
The part of **Account erasure** that removes a closed account's public Avatar
images from AIHUB's origin storage and removes its current Avatar record.

**User Access JWT revocation**:
Invalidating one issued User Access JWT before its normal expiry. It leaves
sibling JWTs and the account's login sessions active.
_Avoid_: session revocation

**Organization Identity Configuration**:
An Organization-owned policy for verifying end-user identity. When active, it
requires Signed User Assertions; when absent or disabled, it permits Declared
User IDs. It records the issuer, a JWKS URL or inline public JWKS, allowed
algorithms, maximum assertion TTL, and active/disabled status. A self-service
JWKS URL is HTTPS on port 443, and a JWKS document holds at most 16 public keys
and 64 KiB. Self-service URL
claims require the issuer and JWKS host to match; inline keys are
operator-provisioned, and an operator releases a claim by disabling the
configuration and recording an audit event
([ADR-0191](docs/adr/0191-organization-identity-issuer-control-and-release.md)).
_Avoid_: JWKS health

**Identity Configuration Revision**:
The public version of an **Organization Identity Configuration**, raised when a save changes its issuer, source, algorithms, lifetime, or status and kept when a save changes none of them. It is distinct from the internal JWKS cache version that keys the **Identity Cache Entry**.
_Avoid_: cache version, ETag as the version itself

**Identity Configuration Precondition**:
An optional condition on an identity-configuration write that it replaces a named **Identity Configuration Revision**, or creates the configuration only when none exists. A stale precondition refuses the write without changing the configuration, its cache, or its audit trail.
_Avoid_: required precondition

**Changed save**:
An identity-configuration save whose content differs from the stored configuration. It raises the **Identity Configuration Revision** and consumes the **Identity Configuration Precondition** it carried, so an **Identical repeat** after it is stale.
_Avoid_: updated configuration for the save itself

**Unchanged save**:
An identity-configuration save whose content is identical to the stored configuration. It keeps the **Identity Configuration Revision**, so an **Identical repeat** carrying that revision can still take effect.
_Avoid_: no-op write

**Identical repeat**:
A request or command re-sent unchanged after an earlier attempt, carrying the same precondition it carried before. Its outcome depends on whether the earlier save was a **Changed save** or an **Unchanged save**.
_Avoid_: bare retry

**Recovery write**:
A new identity-configuration write made after re-reading the stored configuration and reconciling the intended change with its current state, naming the current **Identity Configuration Revision**. It is not an **Identical repeat** of the earlier request.
_Avoid_: retry, repeat

**Identity Cache Entry**:
A temporary copy of API-key authorization data or an Organization's public
verification keys that AIHUB uses while making an identity decision. It is
derived from an authoritative source and never becomes a source of truth.
_Avoid_: durable identity record

**Identity Cache Integrity**:
The guarantee that an Identity Cache Entry may affect authentication only when
AIHUB validates its origin and original validity window. If the verification key
is not configured, Redis entries are bypassed. An unverified entry cannot
authenticate a request or verify an assertion.
_Avoid_: cache trust

**Identity Cache Freshness Deadline**:
The absolute time until an Identity Cache Entry may be used. Storage expiry may
shorten this window but cannot extend it. At a process-local tier, the entry is
bounded by elapsed process time instead of wall-clock time.
_Avoid_: cache TTL

**Signed User Assertion**:
A short-lived signed token issued by an Organization's backend that asserts an
End-User ID under that Organization's active identity policy and is verified
through that Organization's JWKS. A plain value from such an Organization is
rejected, never downgraded.
_Avoid_: API key, plain user ID

**Declared User ID**:
A plain End-User ID supplied by an application when its Organization has no
active Identity Configuration. AIHUB neither cryptographically verifies who it
identifies nor interprets the value; an email address is accepted but stored
and forwarded as-is.
_Avoid_: signed assertion

**Signing-key withdrawal**:
The operator action that removes trust in a compromised Organization signing
key while keeping the Identity Configuration active in signed mode. It replaces
the source with an independently verified inline public JWKS, or suspends the
Organization when no trusted replacement key set exists. It does not fetch the
identity provider, and requests already admitted may finish. Disabling or
releasing the configuration is not withdrawal because it permits Declared User
IDs.
_Avoid_: key revocation (implies immediate fleet-wide invalidation),
configuration disable

**Customer API key**:
An active Organization API key that is not an **Internal API key**, whoever
minted it: an owner or admin through the Bearer self-serve route, or an
operator through the CLI. The fifty-key Bearer creation limit and the
**API key inventory** range over customer API keys alone, so an
operator-minted customer key consumes a self-serve slot. The Sandbox and
Production variants below specialize this term by Environment.
_Avoid_: stored-active key (that count includes internal keys)

**Internal API key**:
An API key AIHUB itself uses — canary, smoke — marked `internal`. It never
appears in a customer API key inventory, does not count toward the fifty-key
limit, and its usage stays off customer statements
([ADR-0097](docs/adr/0097-billing-statements-adjustments-and-closed-months.md)).
Whether customer routes may rotate or revoke one is
[#937](https://github.com/AiHub-Ecosystem/aihub-be/issues/937)'s decision.
_Avoid_: system key, AIHUB key

**API key inventory**:
An Organization's live credentials: its customer API keys with durable status
active, newest first, read owner/admin-only through `limit`/`cursor`
pagination ([ADR-0251](docs/adr/0251-the-organization-api-key-inventory-is-paginated.md)).
It answers which credentials are live; revoked rows stay durable and unlisted
([ADR-0032](docs/adr/0032-organization-api-key-list-boundary.md), as amended
by ADR-0251).
_Avoid_: key list, key registry

**Customer Sandbox API key**:
An Organization-owned API key whose stored authorization permits the Sandbox
Environment. Its prefix does not grant access; the backend checks the key's
stored environment, scope, and Organization policy. Creation permits only
`writing.grade`, `speaking.grade`, or both, and the public demo checks the
selected skill's scope ([ADR-0094](docs/adr/0094-sandbox-demo-key-admission.md)).

**Sandbox trial API key**:
A temporary API key AIHUB issues to a visitor without sign-in for approved
AI Service operations in the Sandbox Environment. A dedicated
AIHUB-operated Organization owns the key and its usage.

**Customer Production API key**:
An Organization-owned API key whose stored authorization permits Production;
its use may incur charges under the Organization's Production policy.

**Sandbox dispatch allowance**:
The maximum number of Sandbox grading dispatches admitted for one Organization
in one UTC calendar month, subject to the shared Sandbox ceiling. Each
Organization receives five from the persisted default, shared across every key,
client, and Writing/Speaking skill, with a shared ceiling of 500; a
month-specific override replaces that default without resetting consumption
and expires with the month, and a month with no persisted default fails closed.
Dispatches reaching the boundary count despite downstream failure or timeout,
while completed successful Writing replays consume none.

**Sandbox allowance override**:
A month-specific total Sandbox dispatch allowance for one Organization that
replaces the default for that month; it is not an additive bonus.

**Creating User Account**:
The AIHUB User Account recorded as the creator of an Organization. It remains
the Organization's creation attribution when membership or current ownership
changes.
_Avoid_: current owner, Organization member

**Sandbox account dispatch cap**:
The maximum number of Sandbox grading dispatches attributed to one Creating
User Account across its Organizations in one UTC calendar month. It is an
outer protection boundary for self-serve Organizations and is separate from
each Organization's own Sandbox dispatch allowance.
_Avoid_: account quota, owner quota

**Sandbox standing pool**:
A reserved portion of the shared Sandbox dispatch ceiling that only an
Organization with an operator grant may use. Self-serve Organizations cannot
consume this portion.
_Avoid_: priority quota, hidden allowance

**Sandbox operator grant**:
An explicit operator authorization that lets an Organization consume the
Sandbox standing pool. It is separate from Organization membership and API-key
scope.
_Avoid_: owner privilege, Production access

**Reservation month**:
The UTC calendar month currently charged by a Sandbox dispatch reservation.
Queued Speaking jobs revalidate the dispatch month's limits and atomically move
the same reservation into that month. A refused move releases the unused unit
from its previous month. The reservation retains its pool snapshot during the
move.
_Avoid_: fixed submission month, completion month

**User identity mode**:
The `user_identity_mode` signal a successful demo key validation reports:
`signed_assertion` when the Organization has an active Identity Configuration,
`declared_id` otherwise. It selects which identity input the demo collects; it
carries no issuer, JWKS, or key detail, and it authorizes nothing on its own.
_Also known as_: `user_identity_mode`

**Writing Task 1 chart asset**:
An AIHUB-published chart image attached to a Writing Task 1 request. Its URL is
publicly readable until its 24-hour expiry or earlier revocation; Organization
and End-User ownership scope upload and completion, not public reads
([ADR-0100](docs/adr/0100-writing-task1-chart-image-uploads.md),
[ADR-0101](docs/adr/0101-writing-charts-use-shared-seaweedfs-host.md),
[ADR-0111](docs/adr/0111-revoke-reported-public-writing-charts.md)).

**Public route convention**:
The naming and response rules every new Public API Route follows: a verb for
actions, a prefix that separates exam content from skill assets, one rule for
what a delete answers, and a fixed place for `me`. Routes published before it
stay as they are and are listed with the reason ([ADR-0129](docs/adr/0129-public-route-and-response-convention.md)).

**Legacy Content Backend**:
The Wispace-owned service that holds IELTS practice content: Writing templates,
the Speaking library, and Listening and Reading tests. AIHUB reads it and
republishes that content in its own contract; it is not an **AI Service**, so
nothing read from it is graded or metered ([ADR-0168](docs/adr/0168-v2-ielts-practice-content-cursor-pagination.md)).
_Avoid_: Wispace backend, wispace-app, legacy backend

**Practice Content**:
The IELTS prompts and tests that AIHUB republishes from the **Legacy Content
Backend** for an **Organization** to practise against. Reading it is not an
AI Service operation: it is neither graded nor metered.
_Avoid_: exam content (ADR-0129 uses it for every `/ielts/` route), templates
(one kind of Practice Content), legacy content

**Grading behavior change**:
A change to the model, prompt, or rubric and evaluation of an AI Service that can
move the bands it returns for the same input, whether or not the response shape
changes. It is not a breaking contract change: it neither bumps the Public API
Contract Version nor starts a new major. Customers are told through the grading
changes log ([ADR-0131](docs/adr/0131-customers-are-told-when-grading-behavior-changes.md)).
_Avoid_: model upgrade, contract change

**Writing priority error**:
A writing issue selected and ranked for the learner to address, with its error
code and a short explanation of why it matters.
_Avoid_: progress insight (the broader analysis of a learner's writing history)

**Writing practice session**:
An ordered series of **Micro-exercises** for one selected Writing priority error
and one Writing task, owned by an **Organization** and **End-User ID** pair in
one **Environment**. The learner can return to generated Micro-exercises in the
session.

**Standalone Long Writing exercise**:
One independent Writing exercise generated from two to four selected Writing
errors, owned by an **Organization** and **End-User ID** pair in one
**Environment**. It has no practice session and retains its exercise snapshot,
attempts, and grades.

**Micro-exercise**:
One generated Writing practice task. A Micro-exercise may be used independently
or as one item in a **Writing practice session**.

**Practice attempt**:
One learner submission for one **Micro-exercise**. It carries the submitted
answers, the score reported by the client, and any score AIHUB verifies.
It is an immutable historical record; a later submission creates another
attempt.

**Practice attempt recorder**:
The module that records one **Practice attempt**: it verifies a short-writing
attempt against stored grades in the same transaction that stores the attempt,
and stamps the attempt's server receipt time. Its ordering is part of its
interface, not a caller's concern.
_Avoid_: attempt service, attempt handler

**Exercise snapshot**:
The immutable exercise data AIHUB retains for one **Micro-exercise**, including
the questions and the answer key needed to reproduce the learner view and
verify a **Practice attempt**.

**Reported practice score**:
The score a client reports when it submits a **Practice attempt**. It is stored
as evidence for comparison and does not establish an AIHUB-verified result.

**Verified writing score**:
The Writing score AIHUB derives only after every Writing answer in a
**Practice attempt** has a matching **Writing exercise grade** for the same
exercise, question and submitted answer.

**Writing exercise grade**:
One **AI Service** grading result for one Writing answer in a **Micro-exercise**.
AIHUB can verify it against a **Practice attempt** only when the exercise,
question and submitted answer match.

**AIHUB-hosted iframe**:
The static embed surface served by AIHUB and rendered inside a **Customer Web
host page**. In relay mode it exchanges exercise data and learner events with its
parent through the agreed message protocol. In session mode it calls AIHUB with an
**Embed session** token. It never holds an AIHUB API key.

**Embed session**:
A short-lived permission for one **AIHUB-hosted iframe** to open one retained
Writing exercise for one **End-User ID**. The customer backend creates it, and it
never gives access to answer material or another exercise.
_Avoid_: practice session (an ordered series of exercises)

**Customer Web host page**:
The parent window that embeds an **AIHUB-hosted iframe**. In relay mode it calls
AIHUB from its backend and relays approved messages between the learner interface
and AIHUB. In session mode it only renders the iframe that its backend requested.

**Writing practice session upstream assignment**:
The binding of a Sandbox Writing practice session to Writing Dev or Writing
Production from its first dispatch through the lifetime of the session.

**Downstream fault**:
An AI Service answer that counts against the service's health: every 5xx, and a
401 or 403 because AIHUB's own credential was rejected rather than the
customer's input. A circuit breaker counts it, and an idempotency attempt it
ends is kept as failed. Other 4xx answers blame the request; 408 and 425 are
retryable but are not a downstream fault.

**Upload session**:
A bounded customer upload: the private bytes staged for it, the published artifact
they may become, and the owner and environment bound at creation. A Writing chart
upload is one specialization.
_Avoid_: upload intent, upload request

**Staged object**:
The private bytes uploaded for one upload session before publication.
_Avoid_: staging blob

**Byte verification**:
The check and re-encoding a feature applies to staged bytes before they become a published artifact. A feature whose storage only describes an object publishes that object without byte verification.
_Avoid_: sanitization, verification stub

**Published artifact**:
The immutable object an upload session becomes after verification. Access
follows the feature's policy. A Speaking Audio asset remains private after
publication.
_Avoid_: final object

**Publication record**:
The durable record binding a published artifact to its owner, environment, and
retention deadline.
_Avoid_: completed upload

**Writing chart upload**:
The short-lived record of one customer chart upload: a private staging object and
the public object it becomes. It is `open` until completed, `rejected` when
refused or revoked, `publishing` while the public object is being written, and
`published` once it is a Writing Task 1 chart asset. Removing an expired upload
removes both objects, whatever state it was in.
_Avoid_: intent, candidate (code terms for a stage of the record, not the record)

**Writing chart revocation**:
Ending public serving of an AIHUB-published chart before its natural expiry.
It stops access through AIHUB-controlled serving; it cannot retrieve copies
others already downloaded or independently cached.
_Avoid_: deletion (without qualification), which can imply every copy is gone.

**Capacity action trigger**:
A policy that connects measured resource and dependency signals, evidence-based
thresholds and windows, remaining headroom, and a human capacity response. It
names who approves cost-bearing action and the time needed to carry it out; it
does not resize automatically.
_Avoid_: autoscaling rule

**Legal Acceptance**:
Durable, append-only evidence that an **AIHUB User Account** accepted a
specific **Legal Document Version** of a **Legal Document Kind**, either for
its own account or on behalf of a new **Self-serve Organization**.
_Avoid_: consent, terms acceptance

**Legal Document Kind**:
The category of legal agreement AIHUB records acceptance for: Terms of Service
or Privacy Policy. It is separate from an Organization's commercial terms.
_Avoid_: terms (unqualified), policy type

**Legal Document Version**:
The stable identifier configured for a deployment that names one published
revision of a **Legal Document Kind**.
_Avoid_: policy revision, consent version
