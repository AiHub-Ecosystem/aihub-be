# Required quota counter (#2471) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the quota counter a required `MeteringService` dependency so no composition root can bill without one, and pin the production binding in a spec.

**Architecture:** Remove the production `NOOP_QUOTA_COUNTER` default; the third constructor parameter is required. Tests that do not exercise quota pass a named `INERT_QUOTA_COUNTER` from shared test support. A metadata spec checks the production module injects `QUOTA_COUNTER` and binds it to `RedisQuotaCounter`.

**Tech Stack:** NestJS, TypeScript, Bun + Jest/Bun test, Nest provider metadata (`Reflect.getMetadata`).

## Global Constraints

- Run `bun run check:changed` after every task; run `bun run verify` once before handoff.
- `bun run test -- ./path/to/focused-file.spec.ts` for unit specs; `bun run test:db -- <path>` for `test/db/` specs; Jest one worker.
- Conventional Commit headers, English, at most 100 chars.
- No new dependency, no public API change, no quota behavior change.
- Hand-written non-spec `src/` files stay at or below 500 code lines.
- Use `@/` imports where existing files do; relative paths for test support as below.

---

### Task 1: Required constructor and named test counter

**Files:**

- Modify: `src/modules/metering/usage-recording/application/metering.service.ts`
- Modify: `test/support/metering/metering.service.spec-support.ts`
- Test: `bun run type-check`

**Interfaces:**

- Produces: `new MeteringService(repository, logger?, quotaCounter, catalog?, telemetry?, undeliveredRepository?)` with required third argument of type `Pick<QuotaCounterPort, 'increment' | 'release'>`; `INERT_QUOTA_COUNTER` exported from test support with the same type.

- [ ] **Step 1: Remove the production default**

Delete:

```ts
const NOOP_QUOTA_COUNTER: Pick<QuotaCounterPort, "increment" | "release"> = {
  increment: async () => "counted",
  release: async () => undefined,
};
```

Change the constructor parameter from:

```ts
    private readonly quotaCounter: Pick<
      QuotaCounterPort,
      'increment' | 'release'
    > = NOOP_QUOTA_COUNTER,
```

to:

```ts
    private readonly quotaCounter: Pick<
      QuotaCounterPort,
      'increment' | 'release'
    >,
```

A required parameter before optional ones is legal TypeScript and makes omission a compile error.

- [ ] **Step 2: Add the named test-only counter**

Append to `test/support/metering/metering.service.spec-support.ts`:

```ts
/**
 * For tests that do not assert quota behavior. Test support only: a composition
 * root must bind a real QuotaCounterPort instead.
 */
export const INERT_QUOTA_COUNTER: Pick<
  QuotaCounterPort,
  "increment" | "release"
> = {
  increment: async () => "counted",
  release: async () => undefined,
};
```

- [ ] **Step 3: Prove the type gate fails**

Run: `bun run type-check`
Expected: FAIL with "Expected 3-6 arguments, but got 1" or "Argument of type 'undefined' is not assignable" at every `new MeteringService(...)` call that omits the counter. Do not fix by restoring a default.

- [ ] **Step 4: Commit**

```bash
git add src/modules/metering/usage-recording/application/metering.service.ts test/support/metering/metering.service.spec-support.ts
git commit -m "refactor(metering): require the quota counter in the finalizer (#2471)"
```

---

### Task 2: Update unit call sites

**Files:**

- Modify: `src/modules/metering/usage-recording/application/metering.service.spec.ts`
- Modify: `src/modules/metering/usage-recording/application/metering.service.timeout.spec.ts`
- Modify: `src/modules/metering/usage-recording/application/metering.service.classification.spec.ts`
- Modify: `src/modules/gateway/graded-request/application/graded-pipeline-engine.spec.ts`
- Test: `bun run test -- src/modules/metering/usage-recording/application/metering.service.spec.ts`

**Interfaces:**

- Consumes: `INERT_QUOTA_COUNTER` from Task 1.

- [ ] **Step 1: Add the import to the four files**

`metering.service.spec.ts` already imports from the support file; extend the existing import:

```ts
import {
  FakeFailureLogger,
  FakeQuotaCounter,
  FakeTelemetry,
  FakeUndeliveredResponseRepository,
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
  input,
} from "../../../../../test/support/metering/metering.service.spec-support";
```

`metering.service.timeout.spec.ts` and `metering.service.classification.spec.ts` use the same relative path; add `INERT_QUOTA_COUNTER` to their existing import lists.

`graded-pipeline-engine.spec.ts` imports `FakeUsageRepository` from `../../../../../test/support/metering/metering.service.spec-support`; change that import to:

```ts
import {
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
} from "../../../../../test/support/metering/metering.service.spec-support";
```

- [ ] **Step 2: Pass the counter at every call that omits it**

In `metering.service.spec.ts`, replace all nine one-argument calls:

```ts
new MeteringService(repository);
```

with:

```ts
new MeteringService(repository, undefined, INERT_QUOTA_COUNTER);
```

and replace the `undefined` third argument in the undelivered-responses helper:

```ts
const service = new MeteringService(
  repository,
  undefined,
  INERT_QUOTA_COUNTER,
  undefined,
  telemetry,
  undelivered
);
```

Leave the calls that already pass `counter`/`quota` unchanged.

In `metering.service.timeout.spec.ts`, replace the three `undefined` third arguments in the multi-line constructors with `INERT_QUOTA_COUNTER`, and replace:

```ts
const slowService = new MeteringService(slow);
const failingService = new MeteringService(failing);
```

with:

```ts
const slowService = new MeteringService(slow, undefined, INERT_QUOTA_COUNTER);
const failingService = new MeteringService(
  failing,
  undefined,
  INERT_QUOTA_COUNTER
);
```

In `metering.service.classification.spec.ts`, replace:

```ts
const service = new MeteringService(repository, logger);
const service = new MeteringService(repository);
```

with:

```ts
const service = new MeteringService(repository, logger, INERT_QUOTA_COUNTER);
const service = new MeteringService(repository, undefined, INERT_QUOTA_COUNTER);
```

In `graded-pipeline-engine.spec.ts`, replace:

```ts
const metering = new MeteringService(usageRepository);
```

with:

```ts
const metering = new MeteringService(
  usageRepository,
  undefined,
  INERT_QUOTA_COUNTER
);
```

- [ ] **Step 3: Run focused unit tests**

Run: `bun run test -- src/modules/metering/usage-recording/application/metering.service.spec.ts src/modules/metering/usage-recording/application/metering.service.timeout.spec.ts src/modules/metering/usage-recording/application/metering.service.classification.spec.ts src/modules/gateway/graded-request/application/graded-pipeline-engine.spec.ts`
Expected: PASS; the existing quota-failure test still stores `quota_unverified`.

- [ ] **Step 4: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add src/modules/metering/usage-recording/application/metering.service.spec.ts src/modules/metering/usage-recording/application/metering.service.timeout.spec.ts src/modules/metering/usage-recording/application/metering.service.classification.spec.ts src/modules/gateway/graded-request/application/graded-pipeline-engine.spec.ts
git commit -m "test(metering): pass an explicit inert quota counter (#2471)"
```

---

### Task 3: Update database-lane call sites

**Files:**

- Modify: `test/db/tenant-isolation/fault-injection/postgres/postgres-result-write-fault.spec.ts`
- Modify: `test/db/billing/unmetered-result-recovery.spec.ts`
- Modify: `test/db/billing/billing-statement.spec.ts`
- Test: `bun run test:db -- test/db/billing/unmetered-result-recovery.spec.ts`

**Interfaces:**

- Consumes: `INERT_QUOTA_COUNTER` from Task 1.

- [ ] **Step 1: Add imports**

`postgres-result-write-fault.spec.ts` (existing import from `../../../../support/gateway/tcp-fault-proxy` shows the depth):

```ts
import { INERT_QUOTA_COUNTER } from "../../../../support/metering/metering.service.spec-support";
```

`unmetered-result-recovery.spec.ts` and `billing-statement.spec.ts` (both under `test/db/billing/`):

```ts
import { INERT_QUOTA_COUNTER } from "../../support/metering/metering.service.spec-support";
```

- [ ] **Step 2: Pass the counter**

`postgres-result-write-fault.spec.ts`, replace the `undefined` third argument:

```ts
metering = new MeteringService(
  new PostgresUsageRepository(holder.prisma),
  NOOP_LOGGER,
  INERT_QUOTA_COUNTER,
  undefined,
  new PrometheusMeteringTelemetryAdapter()
);
```

`unmetered-result-recovery.spec.ts`, replace all three constructors:

```ts
const failingFinalizer = new MeteringService(
  {
    insert: async () => {
      throw new Error("transient database failure");
    },
  },
  undefined,
  INERT_QUOTA_COUNTER
);
```

```ts
    await new MeteringService(
      usageRepository,
      undefined,
      INERT_QUOTA_COUNTER,
    ).finalize({
```

```ts
    finalizer:
      input.finalizer ??
      new MeteringService(usageRepository, undefined, INERT_QUOTA_COUNTER),
```

`billing-statement.spec.ts`:

```ts
const finalizer = new MeteringService(
  new PostgresUsageRepository(client),
  undefined,
  INERT_QUOTA_COUNTER
);
```

- [ ] **Step 3: Run the database lane spec**

Run: `bun run test:db -- ./test/db/billing/unmetered-result-recovery.spec.ts`
Expected: PASS.

- [ ] **Step 4: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add test/db/tenant-isolation/fault-injection/postgres/postgres-result-write-fault.spec.ts test/db/billing/unmetered-result-recovery.spec.ts test/db/billing/billing-statement.spec.ts
git commit -m "test(db): pass an explicit inert quota counter (#2471)"
```

---

### Task 4: Pin the production composition

**Files:**

- Create: `src/modules/metering/testing/metering.module.spec.ts`

**Interfaces:**

- Consumes: `MeteringModule`, `METERING_FINALIZER`, `QUOTA_COUNTER` from the module's public exports; `RedisQuotaCounter` from `quota/infrastructure/redis-quota-counter.ts`.
- Produces: a spec that fails if the finalizer factory stops injecting `QUOTA_COUNTER` or the counter provider stops resolving to `RedisQuotaCounter`.

- [ ] **Step 1: Write the composition spec**

```ts
import type { Provider } from "@nestjs/common";

import { METERING_FINALIZER } from "@/modules/metering/public/metering-finalizer";
import { QUOTA_COUNTER } from "@/modules/metering/public/quota-counter";
import { RedisQuotaCounter } from "@/modules/metering/quota/infrastructure/redis-quota-counter";
import { MeteringModule } from "@/modules/metering/metering.module";

function providers(): readonly Provider[] {
  const metadata: unknown = Reflect.getMetadata("providers", MeteringModule);
  if (!Array.isArray(metadata)) {
    throw new Error("Metering providers metadata is not an array");
  }
  return metadata.filter(
    (value: unknown): value is Provider =>
      value !== null &&
      typeof value === "object" &&
      "provide" in value &&
      ("useValue" in value ||
        "useClass" in value ||
        "useFactory" in value ||
        "useExisting" in value)
  );
}

function providerFor(token: unknown): Provider {
  const found = providers().find(
    (candidate) => "provide" in candidate && candidate.provide === token
  );
  if (found === undefined) throw new Error("Metering provider missing");
  return found;
}

describe("MeteringModule quota counter binding (#2471)", () => {
  it("injects the quota counter into the finalizer factory", () => {
    const finalizer = providerFor(METERING_FINALIZER);
    if (!("useFactory" in finalizer) || !("inject" in finalizer)) {
      throw new Error("finalizer is not a factory provider");
    }
    expect(finalizer.inject).toContain(QUOTA_COUNTER);
  });

  it("binds the quota counter to the Redis implementation", () => {
    const counter = providerFor(QUOTA_COUNTER);
    expect("useValue" in counter).toBe(false);
    if (!("useFactory" in counter)) {
      throw new Error("quota counter is not a factory provider");
    }
    const client = {
      eval: async () => 0,
      get: async () => null,
      quit: async () => "OK",
    };
    // QUOTA_COUNTER factory signature: (client, seeder).
    const instance = counter.useFactory(client, undefined);
    expect(instance).toBeInstanceOf(RedisQuotaCounter);
  });
});
```

- [ ] **Step 2: Run the spec**

Run: `bun run test -- src/modules/metering/testing/metering.module.spec.ts`
Expected: PASS. If it fails because the factory signature differs, adjust the call arguments to match the source, not the spec.

- [ ] **Step 3: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add src/modules/metering/testing/metering.module.spec.ts
git commit -m "test(metering): pin the production quota counter binding (#2471)"
```

---

### Task 5: Final verification

- [ ] **Step 1:** Run `bun run verify`; expected PASS. Record a worker/heap death as inconclusive and re-run the named suite alone rather than skipping it.
- [ ] **Step 2:** Confirm no `NOOP_QUOTA_COUNTER` remains in `src/` with `grep -R "NOOP_QUOTA_COUNTER" src` (no output).

## Self-review notes

- Spec coverage: required constructor → Task 1; named test counter and all call sites → Tasks 2–3; explicit operator no-op unchanged → documented in the spec, no edit; composition spec → Task 4; verification → Task 5.
- No placeholder text; all code blocks are concrete.
- Names consistent: `INERT_QUOTA_COUNTER`, `QUOTA_COUNTER`, `METERING_FINALIZER`, `RedisQuotaCounter`.
- Known limit: the composition spec inspects Nest provider metadata, not a live Nest boot; it proves the binding shape, not Redis connectivity.
