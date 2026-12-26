# Idempotent quota finalization (#918) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one billable, quota-tracked request add exactly one unit to the Redis monthly counter no matter how many times finalization runs, and undo that unit when the durable usage insert fails.

**Architecture:** `QuotaCounterPort.increment` claims a per-request digest in a Redis set stored beside the counter; only a new claim increments. `release` removes the claim and decrements when the usage write fails. `MeteringService` keeps increment-before-insert so `quota_unverified` status is unchanged. A missing counter is seeded from durable usage before the claimed increment is retried; the existing five-minute scrubber remains the bounded healing path.

**Tech Stack:** NestJS/Fastify, TypeScript, ioredis via `RedisMeteringClient.eval`, Prisma/Postgres, Bun + Jest, dependency-cruiser + import-style + file-size gates.

## Global Constraints

- Run `bun run check:changed` after every batch of edits; run `bun run verify` once before handoff.
- `bun run test -- ./path/to/focused-file.spec.ts` for unit specs; `bun run test:db -- <path>` for `test/db/` specs; Jest with one worker.
- Conventional Commit headers: `type(scope): subject`, lowercase scope, at most 100 chars.
- All commit messages in English.
- Keep hand-written non-spec `src/` files at or below 500 code lines.
- No new dependency, no new table, no public API field, no change to ADR-0018 policy.
- Use `@/` imports as existing files do; no `Value.Check`/`Value.Parse` in controllers.
- Working scratch files go under `temp/` and are deleted before handoff.

---

### Task 1: Port contract and fake updates

**Files:**

- Modify: `src/modules/metering/quota/application/quota-counter.port.ts`
- Modify: `test/support/metering/metering.service.spec-support.ts`
- Modify: `test/support/writing/writing-grading.controller.spec-support.ts`
- Modify: `test/integration/shutdown-drain.integration.spec.ts`
- Modify: `test/integration/background-completion-billing.integration.spec.ts`
- Test: `bun run type-check` (compile-level proof)

**Interfaces:**

- Produces: `QuotaCounterSpendRequest` extends `QuotaCounterRequest` with `requestId: string`; `QuotaIncrementResult = 'counted' | 'already'`; `QuotaCounterPort.increment(request: QuotaCounterSpendRequest): Promise<QuotaIncrementResult>`; `QuotaCounterPort.release(request: QuotaCounterSpendRequest): Promise<void>`.

- [ ] **Step 1: Extend the port**

Replace the `QuotaCounterPort` block in `quota-counter.port.ts` with:

```ts
export interface QuotaCounterRequest {
  readonly organizationId: string;
  readonly occurredAt?: Date;
}

export interface QuotaCounterSpendRequest extends QuotaCounterRequest {
  readonly requestId: string;
}

export type QuotaIncrementResult = "counted" | "already";

export interface QuotaCounterPort {
  read(request: QuotaCounterRequest): Promise<number>;
  increment(request: QuotaCounterSpendRequest): Promise<QuotaIncrementResult>;
  release(request: QuotaCounterSpendRequest): Promise<void>;
}
```

Keep every symbol export and `QuotaCounterOverwritePort` / `QuotaCounterSeedPort` unchanged.

- [ ] **Step 2: Update the metering fake**

In `test/support/metering/metering.service.spec-support.ts`, replace `FakeQuotaCounter` with:

```ts
export class FakeQuotaCounter implements QuotaCounterPort {
  readonly increments: string[] = [];
  readonly requestIds: string[] = [];
  readonly releases: string[] = [];
  readonly occurredAt: Date[] = [];
  shouldFail = false;

  read(): Promise<number> {
    return Promise.resolve(0);
  }

  async increment(
    input: QuotaCounterSpendRequest
  ): Promise<QuotaIncrementResult> {
    if (this.shouldFail) {
      throw new Error("quota counter unavailable");
    }
    this.increments.push(input.organizationId);
    this.requestIds.push(input.requestId);
    if (input.occurredAt !== undefined) this.occurredAt.push(input.occurredAt);
    return "counted";
  }

  async release(input: QuotaCounterSpendRequest): Promise<void> {
    this.releases.push(input.requestId);
  }
}
```

Add `QuotaCounterSpendRequest` and `QuotaIncrementResult` to the existing type import from `@/modules/metering/quota/application/quota-counter.port`.

- [ ] **Step 3: Update remaining fakes**

`test/support/writing/writing-grading.controller.spec-support.ts`: change the `satisfies QuotaCounterPort` value to:

```ts
      .overrideProvider(QUOTA_COUNTER)
      .useValue({
        read: async () => this.quotaCount,
        increment: async () => {
          this.quotaCount += 1;
          return 'counted' as const;
        },
        release: async () => undefined,
      } satisfies QuotaCounterPort)
```

`test/integration/shutdown-drain.integration.spec.ts`, the `quota` object:

```ts
const quota: QuotaCounterPort = {
  read: async () => 0,
  increment: async () => "counted",
  release: async () => undefined,
};
```

`test/integration/background-completion-billing.integration.spec.ts`, the `quota` object:

```ts
const quota: Pick<QuotaCounterPort, "increment"> = {
  increment: async () => "counted",
};
```

The increments array assertion in that file already checks organization IDs from charged records; leave it unchanged.

- [ ] **Step 4: Verify compile**

Run: `bun run type-check`
Expected: FAIL only on `RedisQuotaCounter` and `MeteringService` not yet implementing `release`/new signatures; no other file errors.

- [ ] **Step 5: Commit**

```bash
git add src/modules/metering/quota/application/quota-counter.port.ts test/support/metering/metering.service.spec-support.ts test/support/writing/writing-grading.controller.spec-support.ts test/integration/shutdown-drain.integration.spec.ts test/integration/background-completion-billing.integration.spec.ts
git commit -m "refactor(metering): widen quota counter port for spend claims (#918)"
```

---

### Task 2: Redis spend-set adapter

**Files:**

- Modify: `src/modules/metering/quota/infrastructure/redis-quota-counter.ts`
- Modify: `src/modules/metering/quota/infrastructure/redis-quota-counter.spec.ts`
- Modify: `src/modules/metering/quota/infrastructure/quota-counter.model.spec.ts`

**Interfaces:**

- Consumes: `QuotaCounterSpendRequest`, `QuotaIncrementResult`, `QuotaCounterSeedPort` from Task 1.
- Produces: `RedisQuotaCounter.increment` returns `'counted'` once per `(organization, month, requestId)` and `'already'` afterwards; `RedisQuotaCounter.release` undoes a counted claim.

- [ ] **Step 1: Write failing adapter tests**

Add to `redis-quota-counter.spec.ts` (extend `FakeRedis` with `readonly sets = new Map<string, Set<string>>()` and a two-key script dispatcher before these tests):

```ts
it("counts one request once and reports repeats as already counted", async () => {
  const redis = new FakeRedis();
  redis.values.set("aihub:v1:quota:org_acme:2026-09", "4");
  const counter = new RedisQuotaCounter(redis, now);
  const spend = {
    organizationId: "org_acme",
    requestId: "req_1",
  };

  await expect(counter.increment(spend)).resolves.toBe("counted");
  await expect(counter.increment(spend)).resolves.toBe("already");
  await expect(
    counter.increment({ ...spend, requestId: "req_2" })
  ).resolves.toBe("counted");
  expect(redis.values.get("aihub:v1:quota:org_acme:2026-09")).toBe("6");
  expect(redis.sets.get("aihub:v1:quota-spent:org_acme:2026-09")?.size).toBe(2);
});

it("seeds a missing counter after claiming and still counts the request", async () => {
  const redis = new FakeRedis();
  const seeder = seederFor(redis, 7);
  const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

  await expect(
    counter.increment({ organizationId: "org_lost", requestId: "req_1" })
  ).resolves.toBe("counted");
  expect(seeder.seed).toHaveBeenCalledWith("org_lost", now());
  expect(redis.values.get("aihub:v1:quota:org_lost:2026-09")).toBe("8");
});

it("keeps a claim when the seed fails so a retry cannot double count", async () => {
  const redis = new FakeRedis();
  const counter = new RedisQuotaCounter(redis, now, undefined, {
    seed: async () => Promise.reject(new Error("db down")),
  });
  const spend = { organizationId: "org_lost", requestId: "req_1" };

  await expect(counter.increment(spend)).rejects.toThrow("db down");
  expect(redis.sets.get("aihub:v1:quota-spent:org_lost:2026-09")?.size).toBe(1);
});

it("releases only a claimed request and never drops below zero", async () => {
  const redis = new FakeRedis();
  redis.values.set("aihub:v1:quota:org_acme:2026-09", "1");
  const counter = new RedisQuotaCounter(redis, now);
  const spend = { organizationId: "org_acme", requestId: "req_1" };

  await counter.increment(spend);
  await counter.release(spend);
  await counter.release(spend);

  expect(redis.values.get("aihub:v1:quota:org_acme:2026-09")).toBe("1");
  expect(redis.sets.get("aihub:v1:quota-spent:org_acme:2026-09")?.size).toBe(0);
});
```

`FakeRedis.eval` dispatcher (replaces the existing one):

```ts
  async eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (numberOfKeys !== 2) throw new Error('unexpected quota script');
    const [key, spend, digest, ttl] = args.map(String);
    const members = this.sets.get(spend) ?? new Set<string>();
    if (script.includes('SADD')) {
      if (members.has(digest)) return 0;
      members.add(digest);
      this.sets.set(spend, members);
      this.expiries.set(spend, Number(ttl));
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      if (this.failAfterIncrement) throw new Error('redis result was ambiguous');
      return next;
    }
    if (script.includes('SREM')) {
      if (!members.delete(digest)) return 0;
      const value = Number(this.values.get(key) ?? '0');
      if (value <= 0) return 0;
      const next = value - 1;
      this.values.set(key, String(next));
      return next;
    }
    // INCR_CLAIMED_SCRIPT
    if (!this.values.has(key)) return -1;
    const next = Number(this.values.get(key)) + 1;
    this.values.set(key, String(next));
    if (this.failAfterIncrement) throw new Error('redis result was ambiguous');
    return next;
  }
```

Add `readonly expiries = new Map<string, number>()` to `FakeRedis`; apply the increment mutation inside the SADD branch as shown so the fake mirrors the Lua script.

Add `requestId` to every existing `increment` call in this spec. The eight call sites become:

```ts
await counter.increment({ organizationId: "org_acme", requestId: "req_1" });

await counter.increment({
  organizationId: "org_acme",
  requestId: "req_2",
  occurredAt: new Date("2026-10-31T23:59:59.000Z"),
});

await expect(
  counter.increment({ organizationId: "org_lost", requestId: "req_3" })
).rejects.toThrow("Redis quota counter is missing");

await first.increment({ organizationId: "org_acme", requestId: "req_4" });

await counter.increment({ organizationId: "org_acme", requestId: "req_5" });

await expect(
  counter.increment({ organizationId: "org_acme", requestId: "req_6" })
).rejects.toThrow("redis result was ambiguous");

await expect(
  counter.increment({ organizationId: "org_acme", requestId: "req_7" })
).rejects.toThrow("redis down");

await expect(
  counter.increment({ organizationId: "org_acme", requestId: "req_8" })
).rejects.toThrow("Redis quota counter is unavailable");
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun run test -- src/modules/metering/quota/infrastructure/redis-quota-counter.spec.ts`
Expected: FAIL with "unexpected quota script" / new tests missing implementation.

- [ ] **Step 3: Implement the adapter**

At the top of `redis-quota-counter.ts` add:

```ts
import { createHash } from "node:crypto";
```

Replace `INCREMENT_EXISTING_SCRIPT` with:

```ts
// The spend set makes the counter projection idempotent per request (#918).
// A claim is kept when the counter is missing or seeding fails, so a retry
// cannot add a second unit; release is the only path that removes a claim.
const INCREMENT_ONCE_SCRIPT = `
local member = redis.call('SADD', KEYS[2], ARGV[1])
if member == 0 then return 0 end
redis.call('EXPIRE', KEYS[2], ARGV[2])
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('INCR', KEYS[1])
`;

const INCREMENT_CLAIMED_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('INCR', KEYS[1])
`;

const RELEASE_SCRIPT = `
if redis.call('SREM', KEYS[2], ARGV[1]) == 0 then return 0 end
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if tonumber(redis.call('GET', KEYS[1])) <= 0 then return 0 end
return redis.call('DECR', KEYS[1])
`;

function spendKeyForMonth(organizationId: string, now: Date): string {
  return `aihub:v1:quota-spent:${organizationId}:${quotaPeriod(now).key}`;
}

function spendMember(requestId: string): string {
  return createHash("sha256").update(requestId).digest("hex");
}
```

Replace `increment` with:

```ts
  async increment(
    request: QuotaCounterSpendRequest,
  ): Promise<QuotaIncrementResult> {
    if (this.client === undefined) {
      this.health.reportDegraded();
      throw unavailable();
    }

    const client = this.client;
    try {
      const now = request.occurredAt ?? this.now();
      const key = monthKey(request.organizationId, now);
      const spend = spendKeyForMonth(request.organizationId, now);
      const digest = spendMember(request.requestId);
      let result = await client.eval(
        INCREMENT_ONCE_SCRIPT,
        2,
        key,
        spend,
        digest,
        String(QUOTA_TTL_SECONDS),
      );
      if (result === -1) {
        if (this.seeder === undefined) {
          throw internalError('Redis quota counter is missing');
        }
        await this.seeder.seed(request.organizationId, now);
        result = await client.eval(INCREMENT_CLAIMED_SCRIPT, 1, key);
        if (result === -1) {
          throw internalError('Redis quota counter is missing');
        }
      }
      if (result === 0) return 'already';
      if (!isUsableCount(result)) {
        throw internalError('Redis quota counter result is invalid');
      }
      this.health.reportRecovered();
      return 'counted';
    } catch (error) {
      this.health.reportDegraded();
      throw error;
    }
  }

  async release(request: QuotaCounterSpendRequest): Promise<void> {
    if (this.client === undefined) {
      this.health.reportDegraded();
      throw unavailable();
    }

    try {
      const now = request.occurredAt ?? this.now();
      await this.client.eval(
        RELEASE_SCRIPT,
        2,
        monthKey(request.organizationId, now),
        spendKeyForMonth(request.organizationId, now),
        spendMember(request.requestId),
      );
      this.health.reportRecovered();
    } catch (error) {
      this.health.reportDegraded();
      throw error;
    }
  }
```

Update the type import to include `QuotaCounterSpendRequest` and `QuotaIncrementResult`. Keep `read` and `onApplicationShutdown` unchanged.

- [ ] **Step 4: Update the property-test fake**

In `quota-counter.model.spec.ts`, replace `FakeRedis.eval` with a two-key dispatcher matching the Lua scripts:

```ts
  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (numberOfKeys === 1) {
      const key = String(args[0]);
      if (!this.values.has(key)) return Promise.resolve(-1);
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return Promise.resolve(next);
    }
    const [key, spend, digest] = args.map(String);
    const members = this.sets.get(spend) ?? new Set<string>();
    if (script.includes('SADD')) {
      if (members.has(digest)) return Promise.resolve(0);
      members.add(digest);
      this.sets.set(spend, members);
      return Promise.resolve(this.values.has(key) ? Number(this.values.get(key)) + 1 : -1);
    }
    if (!members.delete(digest)) return Promise.resolve(0);
    const value = Number(this.values.get(key) ?? '0');
    return Promise.resolve(value > 0 ? value - 1 : 0);
  }
```

Add `readonly sets = new Map<string, Set<string>>()` to that `FakeRedis`, and change `record()` to call:

```ts
const outcome = this.counter.increment({
  organizationId: ORGANIZATION_ID,
  requestId: `req_${occurredAtMs}_${this.durable.get(month) ?? 0}`,
  occurredAt: new Date(occurredAtMs),
});
```

The existing `assert.rejects(outcome, /missing/)` still matches.

- [ ] **Step 5: Run focused tests**

Run: `bun run test -- src/modules/metering/quota/infrastructure/redis-quota-counter.spec.ts`
Expected: PASS.
Run: `bun run test -- src/modules/metering/quota/infrastructure/quota-counter.model.spec.ts`
Expected: PASS.

- [ ] **Step 6: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add src/modules/metering/quota/infrastructure/redis-quota-counter.ts src/modules/metering/quota/infrastructure/redis-quota-counter.spec.ts src/modules/metering/quota/infrastructure/quota-counter.model.spec.ts
git commit -m "fix(metering): claim quota spend per request before incrementing (#918)"
```

---

### Task 3: Finalizer releases a failed write

**Files:**

- Modify: `src/modules/metering/usage-recording/application/metering.service.ts`
- Modify: `src/modules/metering/usage-recording/application/metering.service.spec.ts`

**Interfaces:**

- Consumes: `QuotaIncrementResult`, `QuotaCounterSpendRequest` from Task 1; `increment`/`release` from Task 2.
- Produces: `MeteringService.finalize` passes `requestId` to the counter and calls `release` only when this call returned `'counted'` and the usage write outcome is `'failed'`.

- [ ] **Step 1: Write failing finalizer tests**

Add to `metering.service.spec.ts`:

```ts
it("counts a repeated finalization of one request only once (#918)", async () => {
  const repository = new FakeUsageRepository();
  const counter = new FakeQuotaCounter();
  const service = new MeteringService(repository, undefined, counter);

  await service.finalize({ ...input, quotaTracked: true });
  await service.finalize({ ...input, quotaTracked: true });

  expect(counter.requestIds).toEqual([input.requestId]);
  expect(counter.releases).toEqual([]);
  expect(repository.records).toHaveLength(2);
});

it("releases the counted unit when the durable usage write fails", async () => {
  const repository = new FakeUsageRepository();
  repository.shouldFail = true;
  const counter = new FakeQuotaCounter();
  const service = new MeteringService(repository, undefined, counter);

  await service.finalize({ ...input, quotaTracked: true });

  expect(counter.releases).toEqual([input.requestId]);
});

it("keeps the counted unit when the usage write only times out", async () => {
  const repository = new FakeUsageRepository();
  repository.delayMs = 150;
  const counter = new FakeQuotaCounter();
  const service = new MeteringService(repository, undefined, counter);

  await service.finalize({ ...input, quotaTracked: true });

  expect(counter.releases).toEqual([]);
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun run test -- src/modules/metering/usage-recording/application/metering.service.spec.ts`
Expected: FAIL — `requestIds`/`releases` are empty or undefined.

- [ ] **Step 3: Wire requestId and release**

In `metering.service.ts`, change the no-op counter and `finalize`:

```ts
const NOOP_QUOTA_COUNTER: Pick<QuotaCounterPort, "increment" | "release"> = {
  increment: async () => "counted",
  release: async () => undefined,
};
```

Constructor parameter type becomes `Pick<QuotaCounterPort, 'increment' | 'release'>`.

Inside `finalize`, before the increment block:

```ts
const spend = {
  organizationId: input.organizationId,
  requestId: input.requestId,
  ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
};
let counted = false;
```

Inside the tracked/billable branch:

```ts
try {
  counted = (await this.quotaCounter.increment(spend)) === "counted";
} catch {
  record = { ...record, meteringStatus: "quota_unverified" };
}
```

After `const outcome = await this.writeBounded(record);`:

```ts
if (outcome === "failed" && counted) {
  try {
    await this.quotaCounter.release(spend);
  } catch {
    // Compensation failure is visible as quota drift; the scrubber heals it.
  }
}
```

Leave `onStatusWritten`, `onBillableWritten`, and the Undelivered block unchanged.

- [ ] **Step 4: Run tests**

Run: `bun run test -- src/modules/metering/usage-recording/application/metering.service.spec.ts`
Expected: PASS, including the existing `quota_unverified` and status-callback tests.

- [ ] **Step 5: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add src/modules/metering/usage-recording/application/metering.service.ts src/modules/metering/usage-recording/application/metering.service.spec.ts
git commit -m "fix(metering): release quota spend only when usage write fails (#918)"
```

---

### Task 4: Seeder interleave regression

**Files:**

- Create: `src/modules/metering/quota/infrastructure/redis-quota-seed.interleave.spec.ts`

**Interfaces:**

- Consumes: real `RedisQuotaCounter` from Task 2, `RedisQuotaSeeder`, `RedisMeteringClient` fake.
- Produces: one regression proving a finalize interleaving with a missing-counter rebuild leaves the counter equal to durable usage plus one.

- [ ] **Step 1: Write the interleave spec**

```ts
import { RedisQuotaCounter } from "./redis-quota-counter";
import { RedisQuotaSeeder } from "./redis-quota-seed";
import type { RedisMeteringClient } from "./redis-metering.client";

class InterleaveRedis implements RedisMeteringClient {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (numberOfKeys === 1) {
      const key = String(args[0]);
      if (script.includes("SET")) {
        if (this.values.has(key)) return 0;
        this.values.set(key, String(args[1]));
        return 1;
      }
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return next;
    }
    const [key, spend, digest] = args.map(String);
    const members = this.sets.get(spend) ?? new Set<string>();
    if (script.includes("SADD")) {
      if (members.has(digest)) return 0;
      members.add(digest);
      this.sets.set(spend, members);
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return next;
    }
    if (!members.delete(digest)) return 0;
    const value = Number(this.values.get(key) ?? "0");
    return value > 0 ? value - 1 : 0;
  }

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<string | null> {
    this.values.set(key, value);
    return "OK";
  }

  async quit(): Promise<unknown> {
    return "OK";
  }
}

describe("quota seed interleaving (#918)", () => {
  it("counts a finalize that lands between the durable read and SET NX", async () => {
    const redis = new InterleaveRedis();
    const now = () => new Date("2026-12-22T10:00:00.000Z");
    const key = "aihub:v1:quota:org_acme:2026-12";
    let releaseDurableRead!: () => void;
    const paused = new Promise<void>((resolve) => {
      releaseDurableRead = resolve;
    });
    const source = {
      billableCount: jest.fn(async () => {
        await paused;
        return 1;
      }),
    };
    const seeder = new RedisQuotaSeeder(redis, source);
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

    const rebuild = counter.read({ organizationId: "org_acme" });
    await Promise.resolve(); // seeder now awaits `paused` before SET NX
    const finalize = counter.increment({
      organizationId: "org_acme",
      requestId: "req_interleaved",
    });
    releaseDurableRead();
    await Promise.all([rebuild, finalize]);

    expect(redis.values.get(key)).toBe("2");
    expect(source.billableCount).toHaveBeenCalledTimes(1);
  });
});
```

Both calls share one `RedisQuotaSeeder` flight for the organization-month key, so the finalize's missing-counter path awaits the same rebuild, then retries the claimed increment.

- [ ] **Step 2: Run the spec**

Run: `bun run test -- src/modules/metering/quota/infrastructure/redis-quota-seed.interleave.spec.ts`
Expected: PASS with counter value `2`. If it fails with `1`, the adapter seeded without retrying the claimed increment.

- [ ] **Step 3: Check and commit**

Run: `bun run check:changed`
Expected: PASS.

```bash
git add src/modules/metering/quota/infrastructure/redis-quota-seed.interleave.spec.ts
git commit -m "test(metering): cover finalize racing a quota seed (#918)"
```

---

### Task 5: Documentation and verification

**Files:**

- Modify: `docs/business-invariants.md`
- Modify: `docs/adr/0257-recover-unmetered-results-from-evidence-stored-with-the-result.md`
- Modify: `docs/operations/quota-reconciliation.md`

**Interfaces:**

- Consumes: completed behavior from Tasks 1–4.

- [ ] **Step 1: Update the invariants register**

In `docs/business-invariants.md` I-9, replace:

```md
- **Status**: **Implemented, evidence incomplete**. Write and projection
  ordering is owned by
  [#918](https://github.com/AiHub-Ecosystem/aihub-be/issues/918) and
  [#1979](https://github.com/AiHub-Ecosystem/aihub-be/issues/1979) (**Tracked
  gap**, P2). (ADR-0016, ADR-0019, ADR-0256, ADR-0257.)
```

with:

```md
- **Status**: **Implemented, evidence incomplete**. The quota projection is
  idempotent per request through a Redis spend claim (#918); the remaining
  write-ordering work is
  [#1979](https://github.com/AiHub-Ecosystem/aihub-be/issues/1979) (**Tracked
  gap**, P2). (ADR-0016, ADR-0019, ADR-0256, ADR-0257.)
```

- [ ] **Step 2: Update ADR-0257**

In `docs/adr/0257-recover-unmetered-results-from-evidence-stored-with-the-result.md`, replace:

```md
- **Usage writes are idempotent.** The insert becomes
  `ON CONFLICT (request_id) DO NOTHING`. A conflict means the row exists and
  is not a write failure. Repeated sweeps and commits whose acknowledgement was
  lost therefore leave exactly one row.
- **The sweep does not touch Redis quota.** The quota reconciler (ADR-0019)
  corrects counters from `usage_records`, in the app every 5 minutes and
  nightly. Drift is bounded and observable. The double `INCR` on repeated
  finalization remains #918. No exactly-once guarantee across Postgres and
  Redis is claimed.
```

with:

```md
- **Usage writes are idempotent.** The insert becomes
  `ON CONFLICT (request_id) DO NOTHING`. A conflict means the row exists and
  is not a write failure. Repeated sweeps and commits whose acknowledgement was
  lost therefore leave exactly one row.
- **The sweep does not touch Redis quota.** The quota reconciler (ADR-0019)
  corrects counters from `usage_records`, in the app every 5 minutes and
  nightly. Drift is bounded and observable. Since #918 a finalization claims a
  per-request spend set before incrementing, so repeated finalization cannot
  add a second unit; a failed usage insert releases the claim and the unit.
  No exactly-once guarantee across Postgres and Redis is claimed.
```

- [ ] **Step 3: Update the runbook**

In `docs/operations/quota-reconciliation.md`, after the paragraph ending "the next pass repairs it from durable usage", add:

```md
The finalizer also keeps a per-organization spend set beside the counter. Its
members are digests of request IDs and it expires with the counter's 40-day
TTL. It is protection state, never billing evidence, and does not replace this
reconciliation: a crash between the increment and the usage insert is still
repaired from `usage_records` on the next pass.
```

- [ ] **Step 4: Verify everything**

Run: `bun run check:changed`
Expected: PASS.
Run: `bun run verify`
Expected: PASS. Record any worker/heap death as inconclusive and re-run the named suite alone rather than skipping it.

- [ ] **Step 5: Commit**

```bash
git add docs/business-invariants.md docs/adr/0257-recover-unmetered-results-from-evidence-stored-with-the-result.md docs/operations/quota-reconciliation.md
git commit -m "docs(metering): record idempotent quota projection (#918)"
```

---

## Self-review notes

- Spec goals map: repeated finalization → Task 2 + Task 3; failed insert → Task 3; seed interleave → Task 4; bounded healing → Task 5 and unchanged scheduler; status/`quota_unverified` untouched → Task 3 keeps increment-before-insert.
- Non-goals honored: no #594 overwrite change, no #945 guard, no new dependency/table/API.
- Type names consistent across tasks: `QuotaCounterSpendRequest`, `QuotaIncrementResult`, `increment`, `release`.
- Known limitation carried from the spec: a timed-out usage write is not released and a failed release is healed by the scrubber within one interval.
