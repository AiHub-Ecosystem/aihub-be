# Runtime configuration

Read this before changing `src/config`, an environment file, a Vault-held secret, or the SeaweedFS client.

`AIHUB_TERMS_VERSION` and `AIHUB_PRIVACY_POLICY_VERSION` are non-secret legal
document versions. Development and test default both to `2026-01-01-dev`;
Production and Sandbox require valid values in `.env.production`, passed by
Compose to both tiers and their slots. A version change is a deployment
configuration change and the prior release ignores these new variables.

- The Nest application has one TypeBox-backed environment schema under `src/config`. It owns names, types, defaults, requiredness, and secret metadata; validate one snapshot before pre-DI consumers such as OpenTelemetry, then expose typed configuration through `@nestjs/config` for DI. Direct `process.env` reads stay inside the configuration boundary; this rule does not cover independent CLI and operational scripts.
- Keep Vault as the source for runtime secret values. The schema records sensitivity but never loads or prints secret values. Preserve existing `NODE_ENV` modes and `AIHUB_RUNTIME_DATABASE_SCOPE` conditions; staging follows production rules.
- Check `.env.example`, `.env.production.example`, and the CI boot fixture against the schema. The CI fixture supplies fake values; it does not define configuration metadata.
- Build one SeaweedFS S3 client per process through a shared factory in the secrets infrastructure. Nest modules receive the client through `SecretsModule`'s public seam; the independent CLI composition root calls the factory with explicit configuration and Vault values. Adapters select their bucket; deployment configuration maps tier-specific bucket values to canonical application variable names.
- Avatar uploads require `aihub-user-asset-staging` in Production and `aihub-sandbox-user-asset-staging` in Sandbox. Both buckets must exist and remain private, with no anonymous policy, before releasing code that uses them; otherwise Avatar storage returns `AVATAR_STORAGE_UNAVAILABLE`. `SEAWEEDFS_USER_ASSET_STAGING_BUCKET` is an optional per-tier override.

## PostgreSQL admission reservation (#588)

`AIHUB_POSTGRES_ADMISSION_CONNECTIONS` is an optional non-secret positive
integer with no default. Enabling it requires explicit values for all four
`AIHUB_POSTGRES_POOL_MAX_*` settings. It carves admission capacity from the
existing cap at the authoritative Identity URL, leaves at least one general
connection, and adds no connections to that URL's aggregate budget. Production
uses the writer URL; Sandbox uses its restricted control-plane-read URL.
Compose passes the Production value to both Production slots and maps
`AIHUB_SANDBOX_POSTGRES_ADMISSION_CONNECTIONS` independently in both Sandbox
slots. No Vault document shape changes.

Leave both settings unset until #560 approves the caps and per-tier
reservation. Unset retains existing sharing; N-1 ignores the new variable and
also shares pools, so isolation is not guaranteed during mixed-version
overlap or rollback. Activation and production evidence remain separate from
implementation. See ADR-0088 and the deploy runbook for PgBouncer backend
capacity limits and the required readiness/metrics checks.

## Speaking job admission bounds (#2272)

Configure each Environment's deployment independently with
`AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT` (default 6),
`AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT` (default 12), and
`AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS` (default 300). Bounds are
nonnegative integers; zero refuses all new jobs. The estimate is a positive
integer. These optional non-secret values need no Vault shape change. Older
releases ignore them; the new release supplies defaults when they are absent.
Production Compose passes those names to both Production slots. For Sandbox,
set the corresponding `AIHUB_SANDBOX_SPEAKING_JOB_*` deployment values in
`.env.production`; Compose maps them to the canonical runtime names in both
Sandbox slots, allowing independent calibration.

The initial 300 seconds is an assumption based on the question-grading timeout,
not a measured p95. After two weeks of available job-duration metrics, review
each Environment separately and manually set the bounds to
`2 × floor(900 / p95 seconds)` and `4 × floor(900 / p95 seconds)`, and update
the duration estimate together. Submission does not query Prometheus. Shared
synchronous dispatch concurrency means these bounds are not a latency SLA.

All processes serving submissions must run the new implementation with
consistent configuration before either bound is guaranteed. Mixed-version
overlap can exceed the bounds; rollback removes the guarantee while preserving
accepted-job processing. Lowering limits does not cancel jobs. No database
constraint prevents older writers from inserting. This describes release
conditions and does not authorize deployment.

## Writing embed sessions (#2594)

Writing embed sessions use `AIHUB_WRITING_EMBED_SESSIONS_ENABLED` for
Production and `AIHUB_SANDBOX_WRITING_EMBED_SESSIONS_ENABLED` for Sandbox in
Compose. Both default to off; a disabled tier returns `403` for session
creation and refuses token-authenticated session calls.

## Process-pressure refusal thresholds (#2424)

**Production only counts for now** (ADR-0280, decision 7).
`docker-compose.production.yml` sets a 200 ms enter threshold, a 120 ms exit
threshold and `AIHUB_PROCESS_PRESSURE_COUNT_ONLY=true` on the Production app
services. AIHUB then counts each time it would start to refuse `best-effort`
work, and refuses nobody. The event loop starts at its second one-second sample
over the threshold within 60 s.

`AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES` defaults to `0` (no CPU
filter). A positive value up to 2 requires **each** of the two stalls to reach
that many CPU cores in the same sample. CPU does not affect recovery, heap
pressure or which stalls enter the CPU histogram. The 2026-12-28 amendment to
ADR-0280 is proposed. Leave the minimum unset until calibration and approval.
First observe the chosen value for at least seven days in count-only mode on
a build that retains saturation shedding. Do not use the shedding-removal
build for that observation.

In the application `AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS` and
`AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO` default to `0`, and a zero enter
threshold disables its signal, so Sandbox and the heap signal stay off until
they have a measured threshold. Never guess a value. The exit
thresholds must stay below their enter thresholds, and
`AIHUB_PROCESS_PRESSURE_HOLD_MS` (default 20000) is how long a signal must stay
below its exit threshold before recovering. `AIHUB_PROCESS_PRESSURE_SAMPLE_MS`
(default 1000) is the governor's sampling interval. These optional non-secret
values need no Vault shape change.

The sampler keeps its own event-loop monitor and resets its window after each
sample, never on scrape, so the `/metrics` histogram cannot be read as pressure
state and one historical spike cannot hold p99 elevated forever. Refusals are
counted as `aihub_capacity_refusals_total{kind="process_pressure",tier=...}`,
and `aihub_process_pressure_active{signal=...}` reports the active signals.
`aihub_process_pressure_starts_total{signal=...}` counts each start. The last two
also move in count-only mode, when no request is refused.
Health, metrics and critical auth routes are never refused.

Operator response: a rising `aihub_capacity_refusals_total` with an active
signal means the process, not the AI Service, is short of capacity. Do not
raise the thresholds to silence it; either shed more work downstream or move
the process to a host with headroom. `best-effort` refusals are the designed
first response and need no operator action beyond watching goodput and p99.
A refusal is counted once per request, in the hook or the dispatcher, never
both: the dispatcher's counter also covers background work with no HTTP call.

## Legacy AI Writing token (ADR-0289, #313)

AIHUB no longer sends `DOWNSTREAM_AI_WRITING_TOKEN` or the `token` field of the
`ai-writing` Vault bundle to AI Writing. Both are optional: an absent, `null` or
empty value starts the process. The field stays in the Vault template, which
renders `null` once the field is deleted. The previous release still requires
it, so delete it from Vault only after every Production and Sandbox slot runs
this release. The Sandbox Writing Dev preview keeps its own
`practice_preview_token`, and `AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN`
fails at startup once the legacy token is gone.
