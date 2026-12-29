# ADR-0283: A short-lived embed session lets the Writing iframe call AIHUB itself

- Status: Accepted; implementation pending (#2592)
- Date: 2026-12-26
- Approval: The AIHUB owner accepted this record on 2026-12-26, including the
  four-hour lifetime, the limit of five grades per question in 24 hours, no
  explanations in the iframe, and images from the AIHUB chart bucket (extended
  on 2026-12-27 to single-segment keys in `ielts-task1`).
- Amended 2026-12-26 after the owner's design review for
  [#2594](https://github.com/AiHub-Ecosystem/aihub-be/issues/2594), before any
  implementation: an attempt limit (decision 11), totals only in results
  (decision 10), and the [Rollout](#rollout) section.
- Amended 2026-12-27 during implementation of
  [#2595](https://github.com/AiHub-Ecosystem/aihub-be/issues/2595): the practice
  session UUID is derived deterministically instead of stored with the
  idempotency reservation (decision 2), and the rollout note records how a
  generated `short_writing` or `long_writing` exercise is handled until #2596.
- Amended 2026-12-27 for [#2624](https://github.com/AiHub-Ecosystem/aihub-be/issues/2624): Sandbox session calls that do not reach a provider use a shared 120-RPM per-creating-key bound instead of spending the API-key's 5-RPM cap.
- Amended 2026-12-27 during implementation of
  [#2596](https://github.com/AiHub-Ecosystem/aihub-be/issues/2596): objective-only
  refusals are removed so `short_writing` and `long_writing` exercises open,
  grade, and verify inside session mode; decision 11 records the leased
  reservation table that bounds grading without blocking learners after a crash.
- Amended 2026-12-27 for [#2597](https://github.com/AiHub-Ecosystem/aihub-be/issues/2597): the owner allowed the iframe image route to read single-segment 16-character lowercase hex chart keys from the shared public `ielts-task1` bucket in both Environments (decision 14).
- Amended 2026-12-27 for [#2647](https://github.com/AiHub-Ecosystem/aihub-be/issues/2647): question-image reads leave the 30-RPM session limit, the Organization's `rate_limit_rpm`, and the shared 120-RPM Sandbox embed counter; they use a dedicated 120-RPM per-session limit in both Environments (decisions 12 and 14).
- Amended 2026-12-27 for [#2653](https://github.com/AiHub-Ecosystem/aihub-be/issues/2653): each process caches immutable pinned bundle files (including `index.html`) in memory and places a bounded FIFO concurrency gate in front of `/embed/` requests while keeping ADR-0149's shared-client bulkheads fail-fast (decision 19).
- Amended 2026-12-29 for [#2700](https://github.com/AiHub-Ecosystem/aihub-be/issues/2700): every iframe session call reads current durable API-key state, so completed revocations and access changes stop the next call without the positive-cache grace period (decision 15).
- Related issue: [#2593](https://github.com/AiHub-Ecosystem/aihub-be/issues/2593), part of [#2592](https://github.com/AiHub-Ecosystem/aihub-be/issues/2592)
- Amends: [ADR-0254](0254-persist-writing-practice-history-behind-an-embedded-iframe.md) decisions 27, 28, 29, 31 and 32, and two of its rejected alternatives
- Related: [ADR-0078](0078-application-security-headers-and-edge-hsts.md), [ADR-0102](0102-writing-task1-image-url-shape-check.md), [ADR-0149](0149-process-local-bulkheads-for-ai-and-object-storage.md), [ADR-0226](0226-fence-api-key-cache-invalidation.md), [ADR-0277](0277-one-public-api-hostname-with-tier-selected-by-key-prefix.md)

## Context

ADR-0254 gives customers an AIHUB-hosted iframe that holds no credential and
makes no network call. The customer's page and backend carry every message. To
show one exercise, a customer must write relay routes, handle the
`wispace-micro` messages, remove answer material, map `feedback` to `comment`
and `verified_score` to top-level counts, and proxy question images.

The owner wants a customer to do as little as possible: one backend call and
one iframe tag. That requires the iframe to call AIHUB, which ADR-0254 rejected
for two reasons:

- **A token in the URL.** In the query it reaches logs, and in the fragment it
  never reaches the server that must set `frame-ancestors`.
- **A direct call.** It would put a credential in the browser.

The first reason goes away when each part does one job: the query keeps the
public values that select `frame-ancestors`, and the fragment carries only the
token. The second remains true, so this record limits what the credential can do.

## Decision

### Creating a session

1. **One session opens one exercise.** The customer backend calls
   `POST /v2/ielts/writing/embed-sessions` with its API key (`writing.exercise`)
   and learner identity. It receives `iframe_url`, `exercise_id` and
   `expires_at`. For another exercise, it calls again.
2. **Two request forms.** The body names either a retained `exercise_id` that the
   learner owns, or the inputs for a new exercise: `topic`, `writing_task`,
   `criterion`, `error_code` and an optional `reference`. For a new exercise,
   AIHUB uses index 1 and derives the practice session UUID deterministically
   with SHA-256 over a fixed label, environment, Organization, End-User,
   `Idempotency-Key` and the validated request inputs, formatted as a UUID. A
   random UUID stored after input preparation would change the idempotency
   fingerprint on retry (causing `409` or a second exercise), so deriving it
   lets a retry reach the same exercise with no extra reservation storage,
   including after a crash before completion. A customer who wants a planned
   series keeps using the practice-session route and opens each result by
   `exercise_id`. In `/v2` 2.40.0 the request body widened from one object to
   `anyOf` so both forms are mutually exclusive; every request valid under
   2.39.0 still validates against the first subschema, which is why the
   accepted-breaking-changes entry for the `oasdiff` report on `exercise_id` and
   `parent_origin` is safe.
3. **`parent_origin`.** The body names the registered origin of the page that will
   hold the iframe. It may be omitted when the configuration has exactly one
   origin. The stored origin must remain an exact lowercase HTTPS origin with
   lowercase ASCII DNS labels or a plain IPv4 host; wildcard, IPv6, and
   directive separators are refused before they can reach `frame-ancestors`.
   An unregistered origin or a missing configuration is refused with `400`
   naming `parent_origin`.
4. **Every call returns a new token.** The idempotency store keeps response
   bodies, so the token is never part of the stored result. A replay returns the
   same `exercise_id` with a new URL. `Idempotency-Key` is required for the form
   that generates an exercise and optional for the other.

### The URL and the token

5. **URL.** `https://<tier host>/embed/writing-micro/v1/?e=<embed_id>&parent=<origin>&mode=session#token=<token>`.
   The tier host comes from fixed configuration. Iframe requests carry no API
   key, so on the shared hostname they reach Production (ADR-0277). A Sandbox URL
   therefore uses `sandbox.aihubproduction.com`.
6. **Token.** 32 random bytes from the existing opaque-token issuer. AIHUB stores
   only its SHA-256 hash, in the runtime database of the request Environment,
   with the owner, `exercise_id`, `embed_id`, parent origin, creating API key and
   expiry. The iframe sends it in the `Authorization` header, never in a URL.
7. **Lifetime.** Four hours from creation, without extension. The token can be
   used more than once until then, so reloading the iframe reopens the exercise.
   Unsent answers are lost on reload, as today. The bundle warns the learner
   before expiry. After expiry it keeps the typed answers visible and asks the
   learner to reopen the exercise from the customer's page.
8. **The fragment stays in place.** The bundle does not remove it. The same URL is
   already in the parent page's `src`, so removal protects nothing, and it breaks
   reload in browsers that restore the frame's last URL.

### What the session can do

9. **Routes.** Session calls use their own routes below
   `/embed/writing-micro/v1/session/`. They read the learner view together with
   the 20 newest attempt summaries for that exercise, submit an attempt, grade a
   question and load a question image. Owner and exercise always come from the session.
10. **Learner view.** AIHUB passes listed fields only: question number, text,
    options, annotation text, hints, and display metadata. `correct`,
    `explanation`, `sample_answer` and `ai_grading_rubric` are never sent,
    before or after a submission. An attempt result shows the total only, not
    which questions were correct. Showing more later needs its own decision.
11. **Grading and attempt limits.** Across all sessions, one exercise accepts at most five
    provider grades per question in any 24 hours. AIHUB reserves the grade before
    dispatch in `writing_embed_grade_reservations` under a `FOR NO KEY UPDATE`
    lock on the owning exercise row, so concurrent requests cannot pass the limit.
    Uncommitted reservations carry a short lease (`expires_at`, the route's hard
    deadline plus 60 seconds) so a process crash between reservation and
    completion stops counting automatically instead of blocking the learner for
    24 hours; committed grades extend `expires_at` to 24 hours after
    `reserved_at` inside the grade and idempotency completion transaction, and
    daily cleanup removes expired rows. Replays and grades that failed without
    being billed do not count (failed dispatches release their reservation
    immediately). Across all
    sessions, one exercise also accepts at most 20 attempts in any 24 hours, so a
    learner cannot submit repeatedly to find the answers from the total. Replays
    and refused submissions do not count. The next attempt or grade receives
    `429` with `Retry-After`. AIHUB records internally which attempts came from a session;
    the public history does not show it. The API-key grading and attempt routes
    are not limited by these rules.
12. **Quota and rate.** Exercise-read, attempt-submit, and grade session calls
    use the creating Organization's quota, metering and `rate_limit_rpm`. Each
    session is first limited to 30 requests per minute on those routes, so one
    learner cannot use up the Organization's allowance. In Sandbox, the two
    non-image calls that do not reach an AI provider (reading the exercise and
    submitting an attempt) share a separate 120-request-per-minute counter per
    creating API key across all its sessions; they do not spend that key's
    5-per-minute Sandbox cap. Only those two routes use this bound.
    Question-image reads
    (`GET /embed/writing-micro/v1/session/questions/{question_no}/image`) reach
    no AI provider and spend no quota; they use a dedicated
    120-request-per-minute limit per session in both Production and Sandbox, and
    do not count against the session's 30 per minute, the Organization's
    `rate_limit_rpm`, or the Sandbox embed counter. The session grade route
    (`POST /embed/writing-micro/v1/session/grades`) and any new session route
    that reaches a provider keep the 5-per-minute cap unless explicitly marked
    otherwise. Creating a session with the API key also keeps that cap.
    Production behavior is unchanged for exercise reads, attempts, and grades.
13. **Idempotency.** The iframe creates one key per learner action. AIHUB stores it
    under the exercise, so a browser-chosen key cannot match a key the customer
    backend used.
14. **Images.** The learner view reports `has_image` (boolean) and never sends
    the stored `question_image` URL. The bundle fetches
    `GET /embed/writing-micro/v1/session/questions/{question_no}/image` with its
    token and shows it as a `data:` URL, which the current `img-src` already
    permits. AIHUB reads only by object key through its S3 client: either a
    non-revoked published chart from its own chart bucket for this Environment,
    or a single-segment 16-character lowercase hex key (`^[0-9a-f]{16}$`) from
    the shared public `ielts-task1` bucket in either Environment (no AIHUB asset
    id or revocation lookup). Both match `AIHUB_CHART_PUBLIC_BASE_URL` with no
    credentials, port, query, fragment, escapes, or traversal, and are checked
    for size (before and while reading), content type, and container signature.
    AIHUB never fetches another host, so this adds no server-side request risk.
    Everything else (including other keys in `ielts-task1` such as
    `speaking-answers/...`) answers `404` and shows a placeholder, and the form
    that generates an exercise refuses a `reference.image_url` outside the chart
    host. Image requests use their own 120-request-per-minute per-session limit
    in both Production and Sandbox and do not spend the session's 30 per minute,
    the Organization's `rate_limit_rpm`, or the Sandbox embed counter (decision
    12).

### When a session stops

15. AIHUB checks these on every session call:

    | Event                                                                         | Effect                                                 |
    | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
    | Four hours pass                                                               | Session ends                                           |
    | The creating API key is revoked, rotated, or expired                          | Session ends, through a fresh durable key lookup       |
    | The creating key loses `writing.exercise` or changes Environment/Organization | Session ends                                           |
    | The Organization is suspended                                                 | Session ends                                           |
    | The parent origin is removed                                                  | Session ends; an open frame no longer survives removal |
    | The learner is erased                                                         | New calls are fenced, then session rows are deleted    |

    Every session call reads the creating key's current durable status, expiry,
    Organization status, Environment binding, scopes, and entitlements. A
    completed control-plane change stops the next call; a request already
    admitted may finish. This path bypasses the positive API-key cache from
    ADR-0226; its cache behavior remains unchanged for other API-key requests.
    The iframe receives one `401` code for an unknown, expired or stopped
    session. There is no route to end one session early: this is practice, not
    an examination, and the customer can remove the iframe. One can be added
    when a customer needs it.

### Frame and messages

16. **CSP.** With `mode=session`, the entry is served with `connect-src 'self'`.
    Without it, `connect-src 'none'` stays, so the relay mode keeps its
    browser-enforced isolation. All other directives are unchanged. The entry is
    served with `Cache-Control: no-store, no-transform`, so the edge does not
    insert scripts into a page that can read the token.
17. **Messages.** Session mode ignores `init` and result messages from the parent.
    It sends `resize` and one new version 1 type, `attempt.completed`, with only
    `exercise_id` and `attempt_id`. The customer may ignore both.
18. **The relay mode stays supported.** A partner that serves the iframe under its
    own domain (ADR-0254 decision 30) uses the relay mode; session URLs name the
    AIHUB host only.

### Burst protection for classroom opens

19. **Bundle cache and `/embed/` FIFO gate (#2653).** A classroom opening the
    iframe together creates a short, legitimate spike that exceeds the runtime
    PostgreSQL pool (10 connections per process) and the
    shared SeaweedFS S3 bulkhead (16 commands per process, ADR-0149). Those
    shared clients stay fail-fast and keep their existing limits so a stalled
    dependency cannot take down the process and other API routes keep their
    share. Two process-local protections sit above them for `/embed/` traffic:

    - **Bundle memory cache.** Because `AIHUB_WRITING_EMBED_BUNDLE_VERSION` is
      pinned per process and published files under
      `embed/writing-micro/<version>/` are immutable (ADR-0254 decision 26),
      `S3WritingEmbedBundleStorage` caches complete file bytes (including
      `index.html`) in a bounded LRU map (`maxEntries: 64`,
      `maxFileBytes: 4 MiB`, `maxTotalBytes: 16 MiB`). Concurrent first reads
      of the same key share one `Singleflight` request with its own `10 s`
      deadline, so one caller's disconnect neither cancels nor poisons the
      shared read. Missing objects (`NoSuchKey`, `NoSuchBucket`, or missing
      response body) and failed or truncated reads are never cached. Files whose
      `Content-Length` exceeds `maxFileBytes` are returned as bytes without
      entering the cache.
    - **Bounded FIFO gate.** Unlike ADR-0149's fail-fast shared-client
      bulkheads, waiting briefly at the `/embed/` boundary is right because a
      classroom open is short-lived, self-limiting traffic that finishes inside
      a few seconds once smoothed. Sandbox measurements at six concurrent
      requests (including about `48 ms` client round trip) gave p50 `129 ms` and
      `39/s` for the entry page, `108 ms` and `54/s` for exercise reads, and
      `213 ms` and `25/s` for question images (`165 ms` server time). Each
      process allows `8` concurrent gated requests (leaving `2` of `10`
      PostgreSQL connections and `8` of `16` S3 commands free for other API
      routes), queues at most `392` waiters in FIFO order, and waits at most
      `7 s`. The `8 + 392` in-flight bound matches nginx's `/embed/`
      `limit_conn 400`; a 40-learner class uses 480 gated requests across its
      entry, exercise, and image phases, with 400 images in the largest phase.
      The 7-second wait is under the iframe's `15 s` client timeout and leaves
      about `3 s` of the `10 s` `attempts` and `questionImage` route deadlines;
      it also exceeds PostgreSQL's `4 s` `statement_timeout` and accounts for
      the S3 client's `5 s` response-header bound.
    - **Where the gate runs.** A Fastify `onRequest` hook acquires the place
      before body parsing, `WritingEmbedSessionGuard`, and controller database
      reads on the entry page (including trailing-slash and traversal paths that
      fall through to `serveEntry`), exercise read, attempt submit, and question
      image routes. Bundle asset files skip the gate and serve bytes straight
      from memory. `POST /embed/writing-micro/v1/session/grades` acquires in
      `onRequest`; the place covers the guard and the short pre-dispatch
      snapshot/idempotency/reservation reads. The grade controller releases it
      in the pipeline's `beforeDispatch` hook, immediately before the AI Service
      call (up to `20 s`), and in its `finally` path for replays or earlier
      errors. Post-AI completion writes remain bounded by the Organization's
      rate/concurrency limits and `GradedPipelineEngine`.
    - **Refusal, release, shedding, and drain.** A full queue, expired wait,
      or shutdown drain returns retryable `503 SERVICE_OVERLOADED` with
      `Retry-After` and jittered `retry_after_ms` (`outageRetryAfterMs()`) in
      the standard error envelope, recorded with `localRefusal: true`; no new
      error code is added. A waiting caller leaves the queue immediately on
      client disconnect, and a held place is released exactly once across
      normal response, error, guard refusal, abort, socket close, and lifecycle
      timeout. Because `/embed/` routes resolve to tier `critical` in
      `requestTierOf`, process-pressure and load-shedding hooks do not refuse
      them; this gate bounds their concurrency instead. During graceful drain
      (`preClose` and `isShuttingDown()`), queued waiters reject immediately
      with `503 SERVICE_OVERLOADED` and new arrivals fail fast so the draining
      slot exits promptly.

## Rollout

- **Off by default.** Runtime configuration enables embed sessions per tier.
  Sandbox is enabled first. Production is enabled only after the owner authorizes
  it and its pinned bundle supports session mode (#2598). The `/v2` document
  stops marking the route as Sandbox-only from contract 2.40.2, and the route
  still answers `403` on a tier where it is off.
- **Safety ships with the token.** The first release that can issue a token also
  contains every check in decision 15, learner erasure of session rows, and the
  deletion of expired ones.
- **Writing types enabled.** Since #2596, both creation forms accept objective,
  `short_writing`, and `long_writing` exercises, and session grading and
  attempt verification work inside the iframe. The former objective-only refusal
  and its metered-but-refused rollout note no longer apply; Production stays off
  until #2598 enables the pinned bundle that supports session mode.

## What a leaked token allows

Any script on the customer's page, any extension the learner installed, and the
learner can read the token. Until it expires, its holder can read one exercise
without its answers, see that exercise's attempt summaries, submit attempts as
that learner up to the attempt limit, and spend at most the grading limit.

It does not give the API key, answer material, another exercise or another
learner. The origin allowlist does **not** stop a holder who calls AIHUB from
outside a browser: `frame-ancestors` controls embedding, not token use. The narrow
scope, the lifetime and the two limits are the protection.

## Alternatives

- **Publish a host script that performs the relay:** rejected. The customer's
  backend would still need relay routes and answer removal.
- **Single-use token exchanged for a session:** rejected. Reload would lose the
  exercise, because browsers partition or block third-party storage.
- **Signed token without storage:** rejected. Each call already checks the key and
  origin, so it saves no lookup and cannot be erased or revoked by itself.
- **Token in the query:** rejected. It would reach access logs.
- **Allow `connect-src 'self'` in both modes:** rejected. It would remove a
  protection from customers who do not need the change.

## Consequences

- A customer integration is one backend call and one iframe tag.
- Browsers now hold a credential that can spend a bounded part of a customer's
  quota.
- Rotating an API key interrupts learners in open sessions. The customer creates a
  new session.
- Learner browsers now call AIHUB directly. Dedicated `/embed/` edge zones
  (`7200r/m`, `burst=1200 nodelay`, `400` concurrent requests per tier and
  client address; `ops/nginx/aihub-api.conf` and `ops/nginx/sandbox.conf`,
  #2598) replace the shared `600r/m` and `20`-connection limits for that prefix
  so a school behind one address opening a cold-cache exercise neither hits nor
  spends the shared API allowance.
- Session rows are personal data. The inventory and the erasure workflow must
  cover them.

## Confirmation

- Route specs check the CSP and cache headers in both modes.
- Contract specs prove that no answer field reaches the learner view, for every
  exercise type.
- Specs cover each row of the table in decision 15, and concurrent grading at the
  limit.
- Tenant-isolation specs cover another Organization, Environment, End-User and
  exercise.
- A browser test completes an exercise on a page that contains only the iframe tag.
