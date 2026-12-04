# Runtime configuration

Read this before changing `src/config`, an environment file, a Vault-held secret, or the SeaweedFS client.

- The Nest application has one TypeBox-backed environment schema under `src/config`. It owns names, types, defaults, requiredness, and secret metadata; validate one snapshot before pre-DI consumers such as OpenTelemetry, then expose typed configuration through `@nestjs/config` for DI. Direct `process.env` reads stay inside the configuration boundary; this rule does not cover independent CLI and operational scripts.
- Keep Vault as the source for runtime secret values. The schema records sensitivity but never loads or prints secret values. Preserve existing `NODE_ENV` modes and `AIHUB_RUNTIME_DATABASE_SCOPE` conditions; staging follows production rules.
- Check `.env.example`, `.env.production.example`, and the CI boot fixture against the schema. The CI fixture supplies fake values; it does not define configuration metadata.
- Build one SeaweedFS S3 client per process through a shared factory in the secrets infrastructure. Nest modules receive the client through `SecretsModule`'s public seam; the independent CLI composition root calls the factory with explicit configuration and Vault values. Adapters select their bucket; deployment configuration maps tier-specific bucket values to canonical application variable names.
- Avatar uploads require `aihub-user-asset-staging` in Production and `aihub-sandbox-user-asset-staging` in Sandbox. Both buckets must exist and remain private, with no anonymous policy, before releasing code that uses them; otherwise Avatar storage returns `AVATAR_STORAGE_UNAVAILABLE`. `SEAWEEDFS_USER_ASSET_STAGING_BUCKET` is an optional per-tier override.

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
