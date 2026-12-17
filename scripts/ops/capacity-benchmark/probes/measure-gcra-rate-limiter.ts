/**
 * Evaluation harness for #1032 (ADR-0269): real-Redis deterministic traces and
 * a fixed-window vs GCRA comparison. It is not wired into production.
 *
 * Run:
 *   GCRA_EVALUATION_REDIS_URL=redis://127.0.0.1:6390/13 bun run measure:gcra-rate-limiter
 *
 * The URL must be loopback; the harness deletes only its own key prefixes and
 * runs `SCRIPT FLUSH` on the dedicated evaluation Redis.
 */
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import Redis from 'ioredis';

import type {
  RateLimitRequest,
  RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS,
  REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA,
  RedisGcraRateLimiter,
  type RedisGcraScriptClient,
  gcraRateLimitKey,
} from '@/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter';
import {
  type RedisRateLimitClient,
  RedisRateLimiter,
  organizationRateLimitKey,
} from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import { integerArrayReply } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';

import { summarizeLatency } from '../../user-access-token-revocation-benchmark/summary';

const OWNED_PATTERNS = [
  'aihub:eval:gcra:rl:*',
  'aihub:v2:rl:gcra-eval:*',
  'aihub:v2:rl:p:*',
  'aihub:v3:rl:org:gcra-eval:*',
  'aihub:v3:rl:org:p:*',
] as const;

const MEMORY_KEYS = 2_000;
const MEMORY_BUSY_EVERY = 5;
const MEMORY_BUSY_REQUESTS = 3;
const ALLOW_KEYS = 1_000;
const ALLOW_OPS = 20_000;
const ALLOW_CONCURRENCY = 8;
const REFUSAL_KEYS = 100;
const REFUSAL_OPS = 5_000;

interface CommandStat {
  readonly calls: number;
  readonly usec: number;
}

interface InfoMap {
  readonly [key: string]: string | undefined;
}

function requiredLoopbackUrl(): string {
  const value = process.env['GCRA_EVALUATION_REDIS_URL']?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(
      'GCRA_EVALUATION_REDIS_URL is required (for example redis://127.0.0.1:6390/13)',
    );
  }
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  if (
    url.protocol !== 'redis:' ||
    !['127.0.0.1', 'localhost', '::1'].includes(host)
  ) {
    throw new Error('GCRA_EVALUATION_REDIS_URL must point at a loopback Redis');
  }
  return value;
}

function createRedis(url: string): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    autoResendUnfulfilledCommands: false,
    connectTimeout: 1_000,
  });
  redis.on('error', () => undefined);
  return redis;
}

async function connectRedis(redis: Redis): Promise<void> {
  await redis.connect();
  await redis.ping();
}

function fixedWindowClient(redis: Redis): RedisRateLimitClient {
  return {
    evalNumbers: async (script, numberOfKeys, ...args) =>
      integerArrayReply(
        await redis.eval(script, numberOfKeys, ...args.map(String)),
      ),
  };
}

function requestForOrganization(
  organizationId: string,
  rateLimitRpm: number,
): RateLimitRequest {
  return {
    organizationId,
    apiKeyId: `ak_${organizationId}`,
    rateLimitRpm,
  };
}

function gcraClient(redis: Redis): RedisGcraScriptClient {
  return {
    evalShaNumbers: async (sha, numberOfKeys, ...args) =>
      integerArrayReply(
        await redis.evalsha(sha, numberOfKeys, ...args.map(String)),
      ),
    evalNumbers: async (script, numberOfKeys, ...args) =>
      integerArrayReply(
        await redis.eval(script, numberOfKeys, ...args.map(String)),
      ),
  };
}

function parseInfo(text: string): InfoMap {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    if (line.length === 0 || line.startsWith('#')) continue;
    const separator = line.indexOf(':');
    if (separator > 0) {
      result[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return result;
}

async function readInfo(redis: Redis, section: string): Promise<InfoMap> {
  return parseInfo(await redis.info(section));
}

async function readCommandStats(
  redis: Redis,
): Promise<Map<string, CommandStat>> {
  const stats = new Map<string, CommandStat>();
  const raw = await readInfo(redis, 'commandstats');
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith('cmdstat_') || value === undefined) continue;
    if (key === 'cmdstat_config|resetstat') continue;
    const fields: Record<string, string> = {};
    for (const part of value.split(',')) {
      const separator = part.indexOf('=');
      if (separator > 0) {
        fields[part.slice(0, separator)] = part.slice(separator + 1);
      }
    }
    const calls = Number(fields['calls'] ?? '0');
    const usec = Number(fields['usec'] ?? '0');
    if (Number.isFinite(calls) && Number.isFinite(usec)) {
      stats.set(key.slice('cmdstat_'.length), { calls, usec });
    }
  }
  return stats;
}

async function readRedisCpuSeconds(redis: Redis): Promise<number> {
  const cpu = await readInfo(redis, 'cpu');
  return (
    Number(cpu['used_cpu_sys'] ?? '0') + Number(cpu['used_cpu_user'] ?? '0')
  );
}

async function deleteOwnedKeys(redis: Redis): Promise<void> {
  for (const pattern of OWNED_PATTERNS) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        500,
      );
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  }
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Trace check failed: ${message}`);
}

async function runTraceChecks(url: string, redis: Redis): Promise<string[]> {
  const passed: string[] = [];
  await deleteOwnedKeys(redis);

  // 1. Single-key burst and pacing on a real Redis clock (limit 60 -> T = 1 s).
  {
    const keyId = 'gcra-eval:trace:burst';
    const limiter = new RedisGcraRateLimiter(gcraClient(redis), () => 0);
    let lastRemaining = -1;
    for (let index = 0; index < 60; index += 1) {
      const decision = await limiter.consume(requestForOrganization(keyId, 60));
      check(decision.allowed, `burst request ${index} should be admitted`);
      lastRemaining = decision.standing?.remaining ?? -1;
    }
    check(lastRemaining === 0, 'burst should leave zero immediate capacity');
    const refused = await limiter.consume(requestForOrganization(keyId, 60));
    check(!refused.allowed, '61st request should be refused');
    check(
      refused.retryAfterMs !== undefined &&
        refused.retryAfterMs > 0 &&
        refused.retryAfterMs <= 1_000,
      `refusal wait should be bounded by one emission interval (1,000 ms), got ${String(refused.retryAfterMs)}`,
    );
    const key = gcraRateLimitKey(keyId);
    check(
      (await redis.type(key)) === 'string',
      'GCRA state should be a string',
    );
    const ttl = await redis.pttl(key);
    check(ttl > 0 && ttl <= 60_000, `GCRA TTL should be bounded, got ${ttl}`);
    const stored = await redis.get(key);
    check(
      stored !== null && /^\d+$/u.test(stored),
      'GCRA state should be decimal TAT microseconds',
    );
    // real-timer-ok: the Redis clock advances one 1 s emission interval in real time
    await delay(1_050);
    const afterWait = await limiter.consume(requestForOrganization(keyId, 60));
    check(afterWait.allowed, 'request after one interval should be admitted');
    passed.push(
      'burst: 60 admitted, 61st refused with a wait inside one 1,000 ms interval, admitted again after 1,050 ms real time',
    );
  }

  // 2. Weighted cost on a real Redis (limit 5 -> T = 12 s).
  {
    const keyId = 'gcra-eval:trace:weighted';
    const limiter = new RedisGcraRateLimiter(gcraClient(redis), () => 0);
    const first = await limiter.consume({
      ...requestForOrganization(keyId, 5),
      costUnits: 2,
    });
    const second = await limiter.consume({
      ...requestForOrganization(keyId, 5),
      costUnits: 2,
    });
    const third = await limiter.consume({
      ...requestForOrganization(keyId, 5),
      costUnits: 2,
    });
    const fourth = await limiter.consume({
      ...requestForOrganization(keyId, 5),
      costUnits: 1,
    });
    check(first.allowed && second.allowed, 'two cost-2 requests should fit');
    check(
      !third.allowed &&
        third.retryAfterMs !== undefined &&
        third.retryAfterMs > 11_000 &&
        third.retryAfterMs <= 12_000,
      `third cost-2 request should wait almost one 12 s interval, got ${String(third.retryAfterMs)}`,
    );
    check(fourth.allowed, 'a unit request should still fit after two cost-2');
    passed.push(
      'weighted cost: 2 + 2 admitted, next cost 2 refused with a wait just under 12 s, cost 1 admitted',
    );
  }

  // 3. Two connections (two processes) contending for one key.
  {
    const secondRedis = createRedis(url);
    await connectRedis(secondRedis);
    try {
      const keyId = 'gcra-eval:trace:concurrent';
      const first = new RedisGcraRateLimiter(gcraClient(redis), () => 0);
      const second = new RedisGcraRateLimiter(gcraClient(secondRedis), () => 0);
      const decisions = await Promise.all([
        ...Array.from({ length: 100 }, async () =>
          first.consume(requestForOrganization(keyId, 60)),
        ),
        ...Array.from({ length: 100 }, async () =>
          second.consume(requestForOrganization(keyId, 60)),
        ),
      ]);
      const admitted = decisions.filter((decision) => decision.allowed).length;
      check(
        admitted === 60,
        `GCRA should admit exactly 60 across connections, got ${admitted}`,
      );

      const fixedKeyId = 'gcra-eval:trace:concurrent-fixed';
      const fixedFirst = new RedisRateLimiter('', fixedWindowClient(redis));
      const fixedSecond = new RedisRateLimiter(
        '',
        fixedWindowClient(secondRedis),
      );
      const fixedDecisions = await Promise.all([
        ...Array.from({ length: 100 }, async () =>
          fixedFirst.consume(requestForOrganization(fixedKeyId, 60)),
        ),
        ...Array.from({ length: 100 }, async () =>
          fixedSecond.consume(requestForOrganization(fixedKeyId, 60)),
        ),
      ]);
      const fixedAdmitted = fixedDecisions.filter(
        (decision) => decision.allowed,
      ).length;
      check(
        fixedAdmitted === 60,
        `fixed window should admit exactly 60 across connections, got ${fixedAdmitted}`,
      );
      passed.push(
        'two connections: 200 concurrent requests on one key admit exactly 60 for both GCRA and fixed window',
      );
    } finally {
      secondRedis.disconnect();
    }
  }

  // 4. Confirmed NOSCRIPT recovery and deadline refusal on a real Redis.
  {
    const keyId = 'gcra-eval:trace:noscript';
    const limiter = new RedisGcraRateLimiter(gcraClient(redis), () => 0);
    await redis.script('FLUSH');
    check(
      !(await scriptLoaded(redis, REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA)),
      'script cache should be empty after SCRIPT FLUSH',
    );
    const recovered = await limiter.consume(requestForOrganization(keyId, 600));
    check(
      recovered.allowed,
      'request should recover from a flushed script cache',
    );
    check(
      await scriptLoaded(redis, REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA),
      'EVAL recovery should reload the script cache',
    );

    await redis.script('FLUSH');
    let deadlineError: unknown;
    try {
      await limiter.consume({
        ...requestForOrganization(keyId, 600),
        deadlineMs: Date.now() + GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS - 100,
      });
    } catch (error) {
      deadlineError = error;
    }
    check(
      typeof deadlineError === 'object' &&
        deadlineError !== null &&
        'code' in deadlineError &&
        deadlineError.code === 'REDIS_UNAVAILABLE',
      'a short deadline should fail closed with REDIS_UNAVAILABLE',
    );
    check(
      !(await scriptLoaded(redis, REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA)),
      'no recovery EVAL should run when the deadline budget is too small',
    );
    const recoveredAgain = await limiter.consume(
      requestForOrganization(keyId, 600),
    );
    check(
      recoveredAgain.allowed,
      'a later request should recover without a deadline',
    );
    passed.push(
      'NOSCRIPT: SCRIPT FLUSH recovers through one EVAL, short deadline fails closed without EVAL, later request recovers',
    );
  }

  // 5. Unavailable Redis fails closed.
  {
    const deadRedis = new Redis('redis://127.0.0.1:1/0', {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      connectTimeout: 100,
      commandTimeout: 100,
    });
    deadRedis.on('error', () => undefined);
    try {
      const limiter = new RedisGcraRateLimiter(gcraClient(deadRedis), () => 0);
      let unavailable: unknown;
      try {
        await limiter.consume(
          requestForOrganization('gcra-eval:trace:down', 600),
        );
      } catch (error) {
        unavailable = error;
      }
      check(
        typeof unavailable === 'object' &&
          unavailable !== null &&
          'code' in unavailable &&
          unavailable.code === 'REDIS_UNAVAILABLE',
        'an unreachable Redis should fail closed with REDIS_UNAVAILABLE',
      );
      passed.push('unavailable Redis: fails closed with REDIS_UNAVAILABLE');
    } finally {
      deadRedis.disconnect();
    }
  }

  await deleteOwnedKeys(redis);
  return passed;
}

interface PassResult {
  readonly ops: number;
  readonly allowed: number;
  readonly refused: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly meanMs: number;
  readonly elapsedMs: number;
  readonly opsPerSecond: number;
  readonly redisCpuUsPerOp: number;
  readonly totalCommandsPerOp: number;
  readonly commandCalls: Readonly<Record<string, number>>;
  readonly commandUsecPerOp: Readonly<Record<string, number>>;
}

async function runSequentialPass(
  redis: Redis,
  limiter: RateLimiterPort,
  keyIds: readonly string[],
  limit: number,
): Promise<PassResult> {
  await deleteOwnedKeys(redis);
  await redis.config('RESETSTAT');
  const cpuBefore = await readRedisCpuSeconds(redis);
  const samples: number[] = [];
  let allowed = 0;
  let refused = 0;
  const started = performance.now();
  for (const keyId of keyIds) {
    const callStarted = performance.now();
    const decision = await limiter.consume(
      requestForOrganization(keyId, limit),
    );
    samples.push(performance.now() - callStarted);
    if (decision.allowed) allowed += 1;
    else refused += 1;
  }
  const elapsedMs = performance.now() - started;
  const cpuAfter = await readRedisCpuSeconds(redis);
  const stats = await readCommandStats(redis);
  const latency = summarizeLatency(samples);
  const commandCalls: Record<string, number> = {};
  const commandUsecPerOp: Record<string, number> = {};
  let totalCommands = 0;
  let totalUsec = 0;
  for (const [name, stat] of stats) {
    commandCalls[name] = stat.calls;
    commandUsecPerOp[name] = Number((stat.usec / samples.length).toFixed(2));
    totalCommands += stat.calls;
    totalUsec += stat.usec;
  }
  return {
    ops: samples.length,
    allowed,
    refused,
    p50Ms: latency.p50Ms,
    p95Ms: latency.p95Ms,
    p99Ms: latency.p99Ms,
    meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    elapsedMs,
    opsPerSecond: (samples.length / elapsedMs) * 1_000,
    redisCpuUsPerOp: ((cpuAfter - cpuBefore) * 1_000_000) / samples.length,
    totalCommandsPerOp: totalCommands / samples.length,
    commandCalls,
    commandUsecPerOp: {
      ...commandUsecPerOp,
      total_usec: Number((totalUsec / samples.length).toFixed(2)),
    },
  };
}

async function runConcurrentPass(
  redis: Redis,
  limiter: RateLimiterPort,
  keyIds: readonly string[],
  limit: number,
): Promise<PassResult> {
  await deleteOwnedKeys(redis);
  await redis.config('RESETSTAT');
  const cpuBefore = await readRedisCpuSeconds(redis);
  const samples: number[] = [];
  let allowed = 0;
  let refused = 0;
  let cursor = 0;
  const started = performance.now();
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const keyId = keyIds[index];
      if (keyId === undefined) return;
      const callStarted = performance.now();
      const decision = await limiter.consume(
        requestForOrganization(keyId, limit),
      );
      samples.push(performance.now() - callStarted);
      if (decision.allowed) allowed += 1;
      else refused += 1;
    }
  };
  await Promise.all(
    Array.from({ length: ALLOW_CONCURRENCY }, async () => {
      await worker();
    }),
  );
  const elapsedMs = performance.now() - started;
  const cpuAfter = await readRedisCpuSeconds(redis);
  const stats = await readCommandStats(redis);
  const latency = summarizeLatency(samples);
  const commandCalls: Record<string, number> = {};
  const commandUsecPerOp: Record<string, number> = {};
  let totalCommands = 0;
  let totalUsec = 0;
  for (const [name, stat] of stats) {
    commandCalls[name] = stat.calls;
    commandUsecPerOp[name] = Number((stat.usec / samples.length).toFixed(2));
    totalCommands += stat.calls;
    totalUsec += stat.usec;
  }
  return {
    ops: samples.length,
    allowed,
    refused,
    p50Ms: latency.p50Ms,
    p95Ms: latency.p95Ms,
    p99Ms: latency.p99Ms,
    meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    elapsedMs,
    opsPerSecond: (samples.length / elapsedMs) * 1_000,
    redisCpuUsPerOp: ((cpuAfter - cpuBefore) * 1_000_000) / samples.length,
    totalCommandsPerOp: totalCommands / samples.length,
    commandCalls,
    commandUsecPerOp: {
      ...commandUsecPerOp,
      total_usec: Number((totalUsec / samples.length).toFixed(2)),
    },
  };
}

function keySequence(
  seed: number,
  keyCount: number,
  ops: number,
  keyIdFor: (index: number) => string,
): string[] {
  let state = seed >>> 0;
  const result: string[] = [];
  for (let index = 0; index < ops; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    result.push(keyIdFor(state % keyCount));
  }
  return result;
}

const fixedBenchmarkKeyId = (index: number): string =>
  `p:xxxxxxxx${String(index)}`;
const gcraBenchmarkKeyId = (index: number): string => `p:${String(index)}`;

async function measureMemory(
  redis: Redis,
  label: 'fixed' | 'gcra',
): Promise<{
  perKeyBytes: number;
  totalKeyBytes: number;
  usedMemoryDelta: number;
  ttlSecondsSample: number;
}> {
  await deleteOwnedKeys(redis);
  const usedBefore = Number(
    (await readInfo(redis, 'memory'))['used_memory'] ?? '0',
  );
  const keyIdFor = label === 'fixed' ? fixedBenchmarkKeyId : gcraBenchmarkKeyId;
  const limiter: RateLimiterPort =
    label === 'fixed'
      ? new RedisRateLimiter('', fixedWindowClient(redis))
      : new RedisGcraRateLimiter(gcraClient(redis));
  for (let index = 0; index < MEMORY_KEYS; index += 1) {
    const requests = index % MEMORY_BUSY_EVERY === 0 ? MEMORY_BUSY_REQUESTS : 1;
    for (let count = 0; count < requests; count += 1) {
      // Limit 2 rpm (T = 30 s): a GCRA key with one request lives 30 s, long
      // enough to finish populating and measuring the whole key set.
      await limiter.consume(requestForOrganization(keyIdFor(index), 2));
    }
  }
  const usedAfter = Number(
    (await readInfo(redis, 'memory'))['used_memory'] ?? '0',
  );
  const pipeline = redis.pipeline();
  for (let index = 0; index < MEMORY_KEYS; index += 1) {
    const keyId = keyIdFor(index);
    const redisKey =
      label === 'fixed'
        ? organizationRateLimitKey(keyId)
        : gcraRateLimitKey(keyId);
    pipeline.memory('USAGE', redisKey);
  }
  const replies = await pipeline.exec();
  let totalKeyBytes = 0;
  let measured = 0;
  for (const reply of replies ?? []) {
    const [error, value] = reply;
    if (error === null && typeof value === 'number') {
      totalKeyBytes += value;
      measured += 1;
    }
  }
  check(
    measured === MEMORY_KEYS,
    `expected ${MEMORY_KEYS} memory samples, got ${measured}`,
  );
  const sampleKeyId = keyIdFor(1);
  const sampleRedisKey =
    label === 'fixed'
      ? organizationRateLimitKey(sampleKeyId)
      : gcraRateLimitKey(sampleKeyId);
  const sampleTtl = await redis.ttl(sampleRedisKey);
  return {
    perKeyBytes: totalKeyBytes / MEMORY_KEYS,
    totalKeyBytes,
    usedMemoryDelta: usedAfter - usedBefore,
    ttlSecondsSample: sampleTtl,
  };
}

function formatMs(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}

function printPass(
  scenario: string,
  format: string,
  pass: number,
  result: PassResult,
): void {
  console.log(
    `| ${scenario} | ${format} | ${pass} | ${result.ops} | ${result.allowed} | ${result.refused} | ${formatMs(result.p50Ms)} | ${formatMs(result.p95Ms)} | ${formatMs(result.p99Ms)} | ${result.meanMs.toFixed(3)} | ${result.opsPerSecond.toFixed(0)} | ${result.redisCpuUsPerOp.toFixed(1)} | ${result.totalCommandsPerOp.toFixed(2)} |`,
  );
}

async function scriptLoaded(redis: Redis, sha: string): Promise<boolean> {
  const reply = integerArrayReply(await redis.script('EXISTS', sha));
  return reply[0] === 1;
}

async function main(): Promise<void> {
  const url = requiredLoopbackUrl();
  const redis = createRedis(url);
  await connectRedis(redis);
  try {
    const server = await readInfo(redis, 'server');
    console.log('## Environment');
    console.log(
      `Redis ${server['redis_version'] ?? 'unknown'}, Node ${process.version}, ${os.platform()} ${os.arch()}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${new Date().toISOString()}`,
    );
    console.log(
      'Loopback Docker Redis; latency is command execution, not the ~100 ms production app-to-Redis round trip.',
    );

    console.log('\n## Real-Redis trace checks');
    const checks = await runTraceChecks(url, redis);
    for (const line of checks) console.log(`- PASS ${line}`);

    console.log(
      '\n## Memory comparison (same key-name length, 2,000 keys, limit 2 rpm so GCRA keys stay alive)',
    );
    const fixedMemory = await measureMemory(redis, 'fixed');
    const gcraMemory = await measureMemory(redis, 'gcra');
    console.log(
      '| Format | avg MEMORY USAGE per key (bytes) | total key bytes | used_memory delta (bytes) | sample TTL (s) |',
    );
    console.log('| --- | ---: | ---: | ---: | ---: |');
    console.log(
      `| fixed-window hash | ${fixedMemory.perKeyBytes.toFixed(1)} | ${fixedMemory.totalKeyBytes} | ${fixedMemory.usedMemoryDelta} | ${fixedMemory.ttlSecondsSample} |`,
    );
    console.log(
      `| GCRA string | ${gcraMemory.perKeyBytes.toFixed(1)} | ${gcraMemory.totalKeyBytes} | ${gcraMemory.usedMemoryDelta} | ${gcraMemory.ttlSecondsSample} |`,
    );
    const savedPercent =
      ((fixedMemory.perKeyBytes - gcraMemory.perKeyBytes) /
        fixedMemory.perKeyBytes) *
      100;
    console.log(
      `Per-key delta: ${(gcraMemory.perKeyBytes - fixedMemory.perKeyBytes).toFixed(1)} bytes (${savedPercent.toFixed(1)}% ${savedPercent >= 0 ? 'saved' : 'larger'} for GCRA).`,
    );

    console.log('\n## Latency / CPU / command comparison');
    console.log(
      '| Scenario | Format | Pass | Ops | Allowed | Refused | p50 ms | p95 ms | p99 ms | mean ms | ops/s | Redis CPU us/op | commands/op |',
    );
    console.log(
      '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    const fixedLimiter = new RedisRateLimiter('', fixedWindowClient(redis));
    const gcraLimiter = new RedisGcraRateLimiter(gcraClient(redis), () => 0);
    const allowPassOne: { format: string; result: PassResult }[] = [];

    for (const pass of [1, 2]) {
      const order =
        pass === 1
          ? (['fixed', 'gcra'] as const)
          : (['gcra', 'fixed'] as const);
      for (const format of order) {
        const isFixed = format === 'fixed';
        const keys = keySequence(
          0x1234_5678,
          ALLOW_KEYS,
          ALLOW_OPS,
          isFixed ? fixedBenchmarkKeyId : gcraBenchmarkKeyId,
        );
        const result = await runSequentialPass(
          redis,
          isFixed ? fixedLimiter : gcraLimiter,
          keys,
          600,
        );
        printPass(
          'allow-path sequential',
          isFixed ? 'fixed-window' : 'GCRA',
          pass,
          result,
        );
        if (pass === 1) {
          allowPassOne.push({
            format: isFixed ? 'fixed-window' : 'GCRA',
            result,
          });
        }
      }
    }
    {
      const fixedKeys = keySequence(
        0x8765_4321,
        ALLOW_KEYS,
        ALLOW_OPS,
        fixedBenchmarkKeyId,
      );
      const fixedResult = await runConcurrentPass(
        redis,
        fixedLimiter,
        fixedKeys,
        600,
      );
      printPass('allow-path 8 concurrent', 'fixed-window', 1, fixedResult);
      const gcraKeys = keySequence(
        0x8765_4321,
        ALLOW_KEYS,
        ALLOW_OPS,
        gcraBenchmarkKeyId,
      );
      const gcraResult = await runConcurrentPass(
        redis,
        gcraLimiter,
        gcraKeys,
        600,
      );
      printPass('allow-path 8 concurrent', 'GCRA', 1, gcraResult);
    }
    {
      const fixedKeys = keySequence(
        0x2468_ace0,
        REFUSAL_KEYS,
        REFUSAL_OPS,
        fixedBenchmarkKeyId,
      );
      const fixedResult = await runSequentialPass(
        redis,
        fixedLimiter,
        fixedKeys,
        5,
      );
      printPass('refusal-heavy sequential', 'fixed-window', 1, fixedResult);
      const gcraKeys = keySequence(
        0x2468_ace0,
        REFUSAL_KEYS,
        REFUSAL_OPS,
        gcraBenchmarkKeyId,
      );
      const gcraResult = await runSequentialPass(
        redis,
        gcraLimiter,
        gcraKeys,
        5,
      );
      printPass('refusal-heavy sequential', 'GCRA', 1, gcraResult);
    }

    console.log(
      '\n## Per-command breakdown (allow-path sequential pass 1, from Redis commandstats)',
    );
    console.log('| Format | Command calls | usec/op |');
    console.log('| --- | --- | ---: |');
    for (const { format, result } of allowPassOne) {
      const calls = Object.entries(result.commandCalls)
        .map(([name, count]) => `${name}=${count}`)
        .join(', ');
      const usec = Object.entries(result.commandUsecPerOp)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(', ');
      console.log(`| ${format} | ${calls} | ${usec} |`);
    }
  } finally {
    await deleteOwnedKeys(redis).catch(() => undefined);
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exitCode = 1;
});
