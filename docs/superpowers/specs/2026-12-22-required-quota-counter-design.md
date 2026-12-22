# Design: Require the quota counter in MeteringService (#2471)

## Context

`MeteringService` currently declares its quota counter as an optional third
constructor parameter defaulting to `NOOP_QUOTA_COUNTER` in
`src/modules/metering/usage-recording/application/metering.service.ts`. A
composition root that forgets to bind `QUOTA_COUNTER` still boots, records
usage and answers requests while never advancing a quota counter. The running
system treats the counter as required; the type says it is optional.

The production Metering module already injects `QUOTA_COUNTER` and binds it to
`RedisQuotaCounter` with a seeder. The deliberate no-op that remains elsewhere,
`UNUSED_QUOTA_COUNTER` in `speaking-operator.module.ts`, is explicitly named for
an erasure path that only calls `read` and never admits a job.

## Goals

- A `MeteringService` that bills cannot be constructed without a quota counter.
- Every test that does not care about quota says so by passing a named inert
  counter, not by relying on a silent default.
- A spec pins that the production composition binds a real counter.

## Non-goals

- No change to quota behavior, spend claims, release, `quota_unverified`,
  ADR-0018 policy, or the public API.
- No change to the Speaking operator's erasure-only read counter.
- No new dependency, module, or runtime configuration.

## Design

### Constructor

Remove `NOOP_QUOTA_COUNTER`. The third constructor parameter becomes required:

```ts
constructor(
  private readonly repository: UsageRepositoryPort,
  private readonly logger: MeteringFailureLoggerPort = NOOP_LOGGER,
  private readonly quotaCounter: Pick<
    QuotaCounterPort,
    'increment' | 'release'
  >,
  private readonly catalog: Readonly<
    Record<string, Pick<OperationDef, 'meteringMode' | 'downstream'>>
  > = OPERATION_CATALOG,
  private readonly telemetry: MeteringTelemetryPort = NOOP_TELEMETRY,
  private readonly undeliveredRepository: UndeliveredResponseRepositoryPort = NOOP_UNDELIVERED_REPOSITORY,
)
```

TypeScript requires a required parameter before any optional ones, so this is a
compile-time guarantee: omitting the counter is a type error at every call
site. The type stays narrow (`increment` and `release`) because `read` is not
part of finalization.

### Test-only inert counter

Export `INERT_QUOTA_COUNTER` from
`test/support/metering/metering.service.spec-support.ts`:

```ts
export const INERT_QUOTA_COUNTER: Pick<
  QuotaCounterPort,
  "increment" | "release"
> = {
  increment: async () => "counted",
  release: async () => undefined,
};
```

Its comment states it is for tests that do not assert quota behavior and that
it must never be used in a composition root. Every `new MeteringService(...)`
call that currently omits the counter is updated to pass this named value.
Calls that already pass a `FakeQuotaCounter` or another explicit counter stay
as they are.

### Composition spec

Add `src/modules/metering/testing/metering.module.spec.ts`, following
`src/modules/identity/testing/identity.module.spec.ts`:

- read `Reflect.getMetadata('providers', MeteringModule)`;
- find the provider with token `METERING_FINALIZER` and assert its `inject`
  array contains `QUOTA_COUNTER`;
- find the provider with token `QUOTA_COUNTER` and assert it resolves through
  the existing `RedisQuotaCounter` factory rather than a constant object.

The spec inspects provider metadata; it does not open Redis or Postgres.

## Failure modes

- A new composition root that forgets `QUOTA_COUNTER` fails at TypeScript
  compile time, before deploy.
- A test that forgets the counter fails at compile time, with the named inert
  value as the documented escape hatch.
- The operator erasure path is unaffected: it passes a separately named
  `Pick<QuotaCounterPort, 'read'>` to a repository that never finalizes.

## Verification

- `bun run check:changed` after the edits.
- `bun run verify` once before handoff.
- Existing metering/gateway/speaking specs and the database lane must stay
  green; quota-increment failure still stores `quota_unverified`.
