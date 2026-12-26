import { type Socket, createServer } from 'node:net';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { AiServiceRecoveryPhases } from '@/config/ai-service-recovery-ramp';

import { RESET_TIMEOUT_MS } from './downstream-circuit-breakers';
import {
  AI_SERVICE_RECOVERY_KEY_PATTERN,
  type AiServiceRecoveryRedisClient,
  RECOVERY_OPEN_TOKEN_TTL_MS,
  RedisAiServiceRecoveryGate,
} from './redis-ai-service-recovery-gate';
import {
  AI_SERVICE_RECOVERY_ACQUIRE_SCRIPT,
  AI_SERVICE_RECOVERY_BREAKER_CLOSED_SCRIPT,
  AI_SERVICE_RECOVERY_BREAKER_OPENED_SCRIPT,
  AI_SERVICE_RECOVERY_OUTCOME_SCRIPT,
  AI_SERVICE_RECOVERY_SNAPSHOT_SCRIPT,
} from './redis-ai-service-recovery-scripts';

interface EvalCall {
  readonly script: string;
  readonly numberOfKeys: number;
  readonly args: readonly string[];
}

class ScriptedRedis implements AiServiceRecoveryRedisClient {
  readonly calls: EvalCall[] = [];
  disconnected = false;

  constructor(private readonly answer: (call: EvalCall) => unknown) {}

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown> {
    const call = { script, numberOfKeys, args };
    this.calls.push(call);
    return this.answer(call);
  }

  on(): this {
    return this;
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

const phases: AiServiceRecoveryPhases = {
  'ai-writing': [
    { ratePerSecond: 0.5, burst: 2, minObservationMs: 30_000 },
    { ratePerSecond: 2, burst: 5, minObservationMs: 60_000 },
  ],
  'ai-speaking': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1_000 }],
};

const WRITING_KEY = 'aihub:breaker-recovery:{ai-writing}:state';
const SPEAKING_KEY = 'aihub:breaker-recovery:{ai-speaking}:state';
const UNAVAILABLE_MARKER =
  'aihub_redis_unavailable_total{seam="breaker_recovery"}';

/** The counter is shared by every spec in this process, so read a difference. */
async function metricValue(marker: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(marker));
  return line === undefined ? 0 : Number(line.slice(marker.length + 1));
}

async function unavailableMoves(
  action: () => Promise<unknown>,
): Promise<number> {
  const before = await metricValue(UNAVAILABLE_MARKER);
  await action();
  return (await metricValue(UNAVAILABLE_MARKER)) - before;
}

function enabledGate(redis: AiServiceRecoveryRedisClient) {
  return new RedisAiServiceRecoveryGate('', phases, redis);
}

describe('RedisAiServiceRecoveryGate', () => {
  describe('when the ramp is off', () => {
    it('admits without touching Redis and opens no connection', async () => {
      const redis = new ScriptedRedis(() => {
        throw new Error('must not be called');
      });
      const gate = new RedisAiServiceRecoveryGate(
        'redis://unused',
        undefined,
        redis,
      );

      expect(gate.isEnabled('ai-writing')).toBe(false);
      expect(gate.isEnabled('ai-speaking')).toBe(false);
      const decision = await gate.acquire('ai-writing');
      expect(decision).toEqual({
        allowed: true,
        permit: {
          pool: 'ai-writing',
          generation: 0,
          phase: 0,
          recovery: false,
        },
      });
      await gate.reportOutcome(
        { pool: 'ai-writing', generation: 0, phase: 0, recovery: false },
        'success',
      );
      await gate.noteBreakerOpened('ai-writing', 'token-1');
      await gate.noteBreakerClosed('ai-writing', 'token-1');
      await expect(gate.readCoordinatorSnapshot()).resolves.toEqual([]);
      expect(redis.calls).toEqual([]);
    });

    it('keeps a pool out of the gate when only the other pool is configured', async () => {
      const redis = new ScriptedRedis(() => [1, 0, 1, 0]);
      const gate = new RedisAiServiceRecoveryGate(
        '',
        { 'ai-writing': phases['ai-writing'] ?? [] },
        redis,
      );

      expect(gate.isEnabled('ai-writing')).toBe(true);
      expect(gate.isEnabled('ai-speaking')).toBe(false);
      const speaking = await gate.acquire('ai-speaking');
      expect(speaking).toMatchObject({
        allowed: true,
        permit: { recovery: false },
      });
      await gate.noteBreakerOpened('ai-speaking', 'token-1');
      expect(redis.calls).toEqual([]);
    });
  });

  describe('acquire', () => {
    it('initializes a fresh process once and sends the phase table on every call', async () => {
      const redis = new ScriptedRedis(() => [1, 0, 4, 1]);
      const gate = enabledGate(redis);

      const first = await gate.acquire('ai-writing');
      const second = await gate.acquire('ai-writing');

      expect(first).toEqual({
        allowed: true,
        permit: {
          pool: 'ai-writing',
          generation: 4,
          phase: 1,
          recovery: true,
        },
      });
      expect(second).toEqual(first);
      expect(redis.calls[0]).toEqual({
        script: AI_SERVICE_RECOVERY_ACQUIRE_SCRIPT,
        numberOfKeys: 1,
        args: [WRITING_KEY, '1', '2', '0.5', '2', '2', '5', '30000', '60000'],
      });
      expect(redis.calls[1]?.args.slice(0, 2)).toEqual([WRITING_KEY, '0']);
      expect(AI_SERVICE_RECOVERY_KEY_PATTERN).toBe('aihub:breaker-recovery:*');
    });

    it('resets a fresh process only once for concurrent first dispatches', async () => {
      let releaseFirst!: (value: unknown) => void;
      const firstAnswer = new Promise<unknown>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;
      const redis = new ScriptedRedis(() => {
        calls += 1;
        return calls === 1 ? firstAnswer : [1, 0, 1, 0];
      });
      const gate = enabledGate(redis);

      const first = gate.acquire('ai-writing');
      const second = gate.acquire('ai-writing');
      const secondDecision = await second;
      releaseFirst([1, 0, 1, 0]);
      await first;

      expect(secondDecision.allowed).toBe(true);
      expect(redis.calls[0]?.args[1]).toBe('1');
      expect(redis.calls[1]?.args[1]).toBe('0');
    });

    it('marks the permit steady once the final phase is passed', async () => {
      const redis = new ScriptedRedis(() => [1, 0, 2, 2]);
      const gate = enabledGate(redis);

      await expect(gate.acquire('ai-writing')).resolves.toEqual({
        allowed: true,
        permit: {
          pool: 'ai-writing',
          generation: 2,
          phase: 2,
          recovery: false,
        },
      });
    });

    it('returns the denial with a retry hint of at least one millisecond', async () => {
      const redis = new ScriptedRedis(() => [0, 125, 3, 0]);
      const gate = enabledGate(redis);
      await expect(gate.acquire('ai-writing')).resolves.toEqual({
        allowed: false,
        retryAfterMs: 125,
      });

      const zeroHint = new ScriptedRedis(() => [0, 0, 3, 0]);
      await expect(
        enabledGate(zeroHint).acquire('ai-writing'),
      ).resolves.toEqual({
        allowed: false,
        retryAfterMs: 1,
      });
    });

    it('counts only recovery-phase admissions on the shared counter', async () => {
      let phase = 0;
      const redis = new ScriptedRedis(() => [1, 0, 1, phase]);
      const gate = enabledGate(redis);
      const before = await metricValue(
        'aihub_breaker_recovery_admitted_total{downstream="ai-writing"}',
      );

      await gate.acquire('ai-writing');
      await gate.acquire('ai-writing');
      phase = 2;
      await gate.acquire('ai-writing');

      await expect(
        metricValue(
          'aihub_breaker_recovery_admitted_total{downstream="ai-writing"}',
        ),
      ).resolves.toBe(before + 2);
    });

    it.each([
      [
        'a command that fails or times out',
        () => new Error('Command timed out'),
      ],
      ['a non-array reply', () => 'not what the script returns'],
      ['a short reply', () => [1, 0]],
      ['a negative retry hint', () => [0, -5, 1, 0]],
      ['a fractional generation', () => [1, 0, 1.5, 0]],
      ['a phase beyond the configured ramp', () => [1, 0, 1, 3]],
    ])('refuses dispatch on %s and counts the seam', async (_name, reply) => {
      const redis = new ScriptedRedis(() => {
        const value = reply();
        if (value instanceof Error) throw value;
        return value;
      });
      const gate = enabledGate(redis);

      const decision = await unavailableMoves(() => gate.acquire('ai-writing'));
      expect(decision).toBe(1);
      await expect(gate.acquire('ai-writing')).resolves.toEqual({
        allowed: false,
        retryAfterMs: 5_000,
      });
    });

    it('refuses dispatch when no Redis client was configured', async () => {
      const gate = new RedisAiServiceRecoveryGate('', phases);

      await expect(
        unavailableMoves(() => gate.acquire('ai-speaking')),
      ).resolves.toBe(1);
      await expect(gate.acquire('ai-speaking')).resolves.toEqual({
        allowed: false,
        retryAfterMs: 5_000,
      });
    });

    it('retries the fresh-process reset after a failed first dispatch', async () => {
      let fail = true;
      const redis = new ScriptedRedis(() => {
        if (fail) throw new Error('Command timed out');
        return [1, 0, 1, 0];
      });
      const gate = enabledGate(redis);

      await gate.acquire('ai-writing');
      fail = false;
      await gate.acquire('ai-writing');

      expect(redis.calls[0]?.args[1]).toBe('1');
      expect(redis.calls[1]?.args[1]).toBe('1');
    });
  });

  describe('reportOutcome', () => {
    it('reports only a permit from an active recovery phase', async () => {
      const redis = new ScriptedRedis(() => 1);
      const gate = enabledGate(redis);

      await gate.reportOutcome(
        { pool: 'ai-writing', generation: 1, phase: 0, recovery: true },
        'provider_failure',
      );
      await gate.reportOutcome(
        { pool: 'ai-writing', generation: 1, phase: 2, recovery: false },
        'success',
      );

      expect(redis.calls).toEqual([
        {
          script: AI_SERVICE_RECOVERY_OUTCOME_SCRIPT,
          numberOfKeys: 1,
          args: [WRITING_KEY, 'provider_failure', '1', '0', '2'],
        },
      ]);
    });

    it('counts the seam when Redis cannot record the outcome', async () => {
      const redis = new ScriptedRedis(() => {
        throw new Error('Command timed out');
      });
      const gate = enabledGate(redis);
      const permit = {
        pool: 'ai-writing' as const,
        generation: 1,
        phase: 0,
        recovery: true,
      };

      await expect(
        unavailableMoves(() => gate.reportOutcome(permit, 'success')),
      ).resolves.toBe(1);
    });

    it('restarts the lowest phase after a failed provider-failure publish', async () => {
      let fail = false;
      const redis = new ScriptedRedis(() => {
        if (fail) throw new Error('Command timed out');
        return [1, 0, 1, 0];
      });
      const gate = enabledGate(redis);
      const permit = {
        pool: 'ai-writing' as const,
        generation: 1,
        phase: 0,
        recovery: true,
      };
      await gate.acquire('ai-writing');
      fail = true;
      await gate.reportOutcome(permit, 'provider_failure');
      fail = false;
      await gate.acquire('ai-writing');
      expect(redis.calls[2]?.args[1]).toBe('1');
    });
  });

  describe('breaker notifications', () => {
    it('records the open token and the matching close', async () => {
      const redis = new ScriptedRedis(() => 1);
      const gate = enabledGate(redis);

      await gate.noteBreakerOpened('ai-speaking', 'token-a');
      await gate.noteBreakerClosed('ai-speaking', 'token-a');

      expect(redis.calls).toEqual([
        {
          script: AI_SERVICE_RECOVERY_BREAKER_OPENED_SCRIPT,
          numberOfKeys: 1,
          args: [SPEAKING_KEY, 'token-a', String(RECOVERY_OPEN_TOKEN_TTL_MS)],
        },
        {
          script: AI_SERVICE_RECOVERY_BREAKER_CLOSED_SCRIPT,
          numberOfKeys: 1,
          args: [SPEAKING_KEY, 'token-a'],
        },
      ]);
    });

    it.each(['open', 'close'] as const)(
      'counts the seam when the %s notification fails',
      async (kind) => {
        const redis = new ScriptedRedis(() => {
          throw new Error('Command timed out');
        });
        const gate = enabledGate(redis);
        const notify = () =>
          kind === 'open'
            ? gate.noteBreakerOpened('ai-writing', 'token-a')
            : gate.noteBreakerClosed('ai-writing', 'token-a');

        await expect(unavailableMoves(notify)).resolves.toBe(1);
      },
    );

    it('restarts the lowest phase on the next acquire after a failed open publish', async () => {
      let failOpen = true;
      const redis = new ScriptedRedis(() => {
        if (failOpen) throw new Error('Command timed out');
        return [1, 0, 1, 0];
      });
      const gate = enabledGate(redis);
      await gate.acquire('ai-writing');
      expect(redis.calls[0]?.args[1]).toBe('1');

      await gate.noteBreakerOpened('ai-writing', 'token-a');
      failOpen = false;
      await gate.acquire('ai-writing');
      expect(redis.calls[2]?.args[1]).toBe('1');
    });

    it('ignores notifications for a pool the gate does not pace', async () => {
      const redis = new ScriptedRedis(() => 1);
      const gate = new RedisAiServiceRecoveryGate(
        '',
        { 'ai-writing': phases['ai-writing'] ?? [] },
        redis,
      );

      await gate.noteBreakerOpened('ai-speaking', 'token-a');
      await gate.noteBreakerClosed('ai-speaking', 'token-a');
      expect(redis.calls).toEqual([]);
    });
  });

  describe('readCoordinatorSnapshot', () => {
    it('maps the flat coordinator reply for each configured pool', async () => {
      const redis = new ScriptedRedis(() => ['1', '7', '2', '9']);
      const gate = enabledGate(redis);

      await expect(gate.readCoordinatorSnapshot()).resolves.toEqual([
        {
          downstream: 'ai-writing',
          active: true,
          phase: 1,
          admittedTotal: 7,
          ratePerSecond: 2,
          burst: 5,
        },
        {
          downstream: 'ai-speaking',
          active: false,
          phase: 2,
          admittedTotal: 9,
          ratePerSecond: 0,
          burst: 0,
        },
      ]);
      expect(redis.calls).toEqual([
        {
          script: AI_SERVICE_RECOVERY_SNAPSHOT_SCRIPT,
          numberOfKeys: 2,
          args: [WRITING_KEY, SPEAKING_KEY],
        },
      ]);
    });

    it('reports a pool with no state yet as inactive with zero admissions', async () => {
      const redis = new ScriptedRedis(() => ['', '']);
      const gate = new RedisAiServiceRecoveryGate(
        '',
        { 'ai-writing': phases['ai-writing'] ?? [] },
        redis,
      );

      await expect(gate.readCoordinatorSnapshot()).resolves.toEqual([
        {
          downstream: 'ai-writing',
          active: false,
          phase: 0,
          admittedTotal: 0,
          ratePerSecond: 0,
          burst: 0,
        },
      ]);
    });

    it.each([
      ['a malformed reply', () => ['1']],
      ['a non-numeric phase', () => ['one', '7', '2', '9']],
      ['a command that fails', () => new Error('Command timed out')],
    ])('returns no samples on %s and counts the seam', async (_name, reply) => {
      const redis = new ScriptedRedis(() => {
        const value = reply();
        if (value instanceof Error) throw value;
        return value;
      });
      const gate = enabledGate(redis);

      const snapshots = await unavailableMoves(() =>
        gate.readCoordinatorSnapshot(),
      );
      expect(snapshots).toBe(1);
      await expect(gate.readCoordinatorSnapshot()).resolves.toEqual([]);
    });

    it('returns no samples when no pool is configured', async () => {
      const redis = new ScriptedRedis(() => []);
      const gate = new RedisAiServiceRecoveryGate('', undefined, redis);
      await expect(gate.readCoordinatorSnapshot()).resolves.toEqual([]);
      expect(redis.calls).toEqual([]);
    });
  });

  it('disconnects its Redis client on module destroy', () => {
    const redis = new ScriptedRedis(() => [1, 0, 1, 0]);
    const gate = enabledGate(redis);

    gate.onModuleDestroy();

    expect(redis.disconnected).toBe(true);
  });

  it('opens its Redis connection eagerly when constructed with a URL', async () => {
    const sockets: Socket[] = [];
    let connected: (() => void) | undefined;
    const connection = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      connected?.();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : 0;
    const gate = new RedisAiServiceRecoveryGate(
      `redis://127.0.0.1:${port}`,
      phases,
    );
    try {
      // real-timer-ok: wait for the gate's eager Redis socket to connect, bounded by the timeout below.
      await Promise.race([
        connection,
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(new Error('gate did not connect eagerly')),
            1_500,
          );
        }),
      ]);
      expect(sockets.length).toBeGreaterThan(0);
    } finally {
      gate.onModuleDestroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('derives the breaker hold TTL from the reset timeout and the longest operation deadline', () => {
    const longest = Math.max(
      ...OPERATION_IDS.map(
        (operation) => OPERATION_CATALOG[operation].timeoutMs,
      ),
    );
    expect(RECOVERY_OPEN_TOKEN_TTL_MS).toBe(RESET_TIMEOUT_MS + longest);
  });
});
