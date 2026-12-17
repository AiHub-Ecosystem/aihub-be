import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { rateLimitWindow } from '@/modules/gateway/admission/application/rate-limit-window';
import { organizationRateLimitKey } from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import { createSandboxTestRedis } from '../shared/database';

async function startWorker(): Promise<{
  child: ChildProcess;
  consume(
    organizationId: string,
    apiKeyId: string,
    path: string,
    clock: number,
  ): Promise<unknown>;
}> {
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/jest/bin/jest.js'),
      '--config',
      'jest.config.db-worker.cjs',
      '--runInBand',
      '--runTestsByPath',
      join(__dirname, 'rate-clock.worker.spec.ts'),
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], env: process.env },
  );
  if (child.stdout === null) throw new Error('Worker stdout is required');
  const lines = createInterface({ input: child.stdout });
  let result: ((answer: unknown) => void) | undefined;
  let failed: ((error: Error) => void) | undefined;
  let ready: (() => void) | undefined;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  child.once('error', (error) => failed?.(error));
  child.once('exit', () => failed?.(new Error('Rate worker exited')));
  lines.on('line', (line) => {
    if (line === 'RATE_READY') ready?.();
    if (line.startsWith('RATE_RESULT:')) result?.(JSON.parse(line.slice(12)));
  });
  child.stderr?.on('data', () => undefined);
  try {
    // real-timer-ok: bound startup of an independent Node process, not admission timing
    await Promise.race([
      started,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Rate worker startup timeout')),
          45_000,
        );
        timer.unref();
        void started.finally(() => clearTimeout(timer)).catch(() => undefined);
      }),
    ]);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return {
    child,
    consume(organizationId, apiKeyId, path, clock) {
      return new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          reject(new Error('Rate worker is not running'));
          return;
        }
        // real-timer-ok: bound IPC/Redis failure in the independent-process proof
        const timer = setTimeout(
          () => reject(new Error('Rate worker command timeout')),
          10_000,
        );
        result = (answer) => {
          clearTimeout(timer);
          resolve(answer);
        };
        failed = (error) => {
          clearTimeout(timer);
          reject(error);
        };
        child.stdin?.write(
          `${JSON.stringify([organizationId, apiKeyId, path, clock])}\n`,
        );
      });
    },
  };
}

describe('shared rate windows with divergent application clocks', () => {
  const redis = createSandboxTestRedis();
  const workers: Awaited<ReturnType<typeof startWorker>>[] = [];
  const keys: string[] = [];

  async function clock(): Promise<number> {
    const [seconds, micros] = await redis.time();
    return Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
  }

  async function organizationInWindow(
    min: number,
    max = 60_000,
  ): Promise<string> {
    const now = await clock();
    let organizationId: string;
    do {
      organizationId = `org_clock_${randomUUID()}`;
    } while (
      rateLimitWindow(organizationId, now).resetInMs < min ||
      rateLimitWindow(organizationId, now).resetInMs > max
    );
    keys.push(organizationRateLimitKey(organizationId));
    return organizationId;
  }

  beforeAll(async () => {
    workers.push(await startWorker());
    workers.push(await startWorker());
  }, 90_000);

  afterAll(async () => {
    for (const { child } of workers) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('spends one allowance across ordinary and graded processes despite skew and clock steps', async () => {
    const [first, second] = workers;
    if (first === undefined || second === undefined)
      throw new Error('Workers missing');
    expect(first.child.pid).not.toBe(second.child.pid);
    const organizationId = await organizationInWindow(30_000);
    const apiKeyIds = [`ak_clock_${randomUUID()}`, `ak_clock_${randomUUID()}`];
    const now = await clock();
    const answers: unknown[] = [];
    for (let index = 0; index < 4; index += 1) {
      answers.push(
        ...(await Promise.all([
          first.consume(
            organizationId,
            apiKeyIds[index % 2] ?? 'ak_clock_missing',
            'ordinary',
            now - 180_000 + index * 60_000,
          ),
          second.consume(
            organizationId,
            apiKeyIds[(index + 1) % 2] ?? 'ak_clock_missing',
            'graded',
            now + 180_000 - index * 60_000,
          ),
        ])),
      );
    }
    const admitted = answers.filter(
      (answer) =>
        typeof answer === 'object' &&
        answer !== null &&
        (('allowed' in answer && answer.allowed === true) ||
          ('stage' in answer && answer.stage === 'admitted')),
    );
    expect(admitted).toHaveLength(4);

    await expect(
      first.consume(organizationId, 'ak_clock_third', 'ordinary', now),
    ).resolves.toMatchObject({ allowed: false });
    const otherOrganization = await organizationInWindow(30_000);
    await expect(
      second.consume(otherOrganization, 'ak_clock_other', 'graded', now),
    ).resolves.toMatchObject({ stage: 'admitted' });
  });

  it('returns Redis reset durations and additive refusal jitter on both paths', async () => {
    const organizationId = await organizationInWindow(30_000);
    const apiKeyId = `ak_clock_${randomUUID()}`;
    const refusals: { retry: number; reset: number }[] = [];
    for (let index = 0; index < 8; index += 1) {
      const worker = workers[index % 2];
      if (worker === undefined) throw new Error('Worker missing');
      const path = index % 2 === 0 ? 'ordinary' : 'graded';
      const before = await clock();
      const answer = await worker.consume(
        organizationId,
        apiKeyId,
        path,
        before + (index % 2 === 0 ? -180_000 : 180_000),
      );
      const after = await clock();
      if (typeof answer !== 'object' || answer === null)
        throw new Error('Invalid decision');
      const standing =
        'standing' in answer
          ? answer.standing
          : 'rate' in answer
            ? answer.rate
            : undefined;
      if (
        typeof standing !== 'object' ||
        standing === null ||
        !('resetInMs' in standing) ||
        typeof standing.resetInMs !== 'number'
      )
        throw new Error('Missing reset');
      expect(standing.resetInMs).toBeGreaterThanOrEqual(
        rateLimitWindow(organizationId, after).resetInMs,
      );
      expect(standing.resetInMs).toBeLessThanOrEqual(
        rateLimitWindow(organizationId, before).resetInMs,
      );
      if (index >= 4) {
        if (
          !('retryAfterMs' in answer) ||
          typeof answer.retryAfterMs !== 'number'
        )
          throw new Error('Missing retry hint');
        refusals.push({
          retry: answer.retryAfterMs,
          reset: standing.resetInMs,
        });
      }
    }
    expect(refusals).toHaveLength(4);
    for (const { retry, reset } of refusals) {
      expect(retry).toBeGreaterThanOrEqual(reset);
      expect(retry).toBeLessThan(Number(reset) + 1_000);
    }
  });

  it('opens the next allowance only after a real Redis boundary', async () => {
    const organizationId = await organizationInWindow(1_500, 2_500);
    const apiKeyId = `ak_clock_${randomUUID()}`;
    const worker = workers[0];
    if (worker === undefined) throw new Error('Worker missing');
    const now = await clock();
    for (let index = 0; index < 4; index += 1) {
      await expect(
        worker.consume(organizationId, apiKeyId, 'ordinary', now),
      ).resolves.toMatchObject({ allowed: true });
    }
    await expect(
      worker.consume(organizationId, apiKeyId, 'graded', now + 600_000),
    ).resolves.toMatchObject({ stage: 'rate_limit' });
    const reset = rateLimitWindow(organizationId, await clock()).resetInMs;
    // real-timer-ok: only elapsed Redis time can prove a genuine authoritative reset
    await new Promise((resolve) => setTimeout(resolve, reset + 25));
    await expect(
      worker.consume(organizationId, apiKeyId, 'graded', now - 600_000),
    ).resolves.toMatchObject({ stage: 'admitted', rate: { remaining: 3 } });
  });

  it.each(['ordinary', 'graded'])(
    'fails closed on malformed retained state through %s',
    async (path) => {
      const worker = workers[0];
      if (worker === undefined) throw new Error('Worker missing');
      const organizationId = await organizationInWindow(30_000);
      const apiKeyId = `ak_clock_${randomUUID()}`;
      const rateKey = organizationRateLimitKey(organizationId);
      for (const count of ['bad', '-1', '0', '1.5', '9007199254740991']) {
        await redis.hset(rateKey, 'window', '1', 'count', count);
        await redis.expire(rateKey, 120);
        await expect(
          worker.consume(organizationId, apiKeyId, path, await clock()),
        ).resolves.toMatchObject({
          code: 'REDIS_UNAVAILABLE',
          httpStatus: 503,
          retryable: true,
        });
        expect(await redis.hget(rateKey, 'count')).toBe(count);
      }
      const window = rateLimitWindow(organizationId, await clock()).index;
      for (const state of [
        { fields: { window: String(window + 1), count: '1' }, ttl: true },
        { fields: { count: '1' }, ttl: true },
        { fields: { window: String(window), count: '1' }, ttl: false },
      ]) {
        await redis.del(rateKey);
        await redis.hset(rateKey, state.fields);
        if (state.ttl) await redis.expire(rateKey, 120);
        await expect(
          worker.consume(organizationId, apiKeyId, path, await clock()),
        ).resolves.toMatchObject({
          code: 'REDIS_UNAVAILABLE',
          retryable: true,
        });
        expect(await redis.hgetall(rateKey)).toEqual(state.fields);
      }
      await redis.del(rateKey);
      await redis.set(rateKey, 'wrong-type', 'EX', 120);
      await expect(
        worker.consume(organizationId, apiKeyId, path, await clock()),
      ).resolves.toMatchObject({ code: 'REDIS_UNAVAILABLE', retryable: true });
      await redis.del(rateKey);
      await expect(
        worker.consume(organizationId, apiKeyId, path, await clock()),
      ).resolves.toMatchObject(
        path === 'ordinary' ? { allowed: true } : { stage: 'admitted' },
      );
    },
  );
});
