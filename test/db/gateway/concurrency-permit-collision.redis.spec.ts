import type Redis from 'ioredis';

import {
  ACQUIRE_CONCURRENCY_SCRIPT,
  ACQUIRE_SANDBOX_CONCURRENCY_SCRIPT,
  CONCURRENCY_STALE_LEASE_MS,
} from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import {
  type RedisGatewayClient,
  createRedisGatewayClient,
} from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import { sandboxTestRedisUrl } from '../shared/database';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

let redis: Redis;
let client: RedisGatewayClient;

beforeAll(async () => {
  redis = await openFlushedSandboxRedis();
  const created = createRedisGatewayClient(sandboxTestRedisUrl());
  if (created === undefined) throw new Error('expected a Redis gateway client');
  client = created;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.ping();
      break;
    } catch (error) {
      if (attempt >= 20) throw error;
      // real-timer-ok: waits for the Redis socket to connect before any script runs
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

afterAll(async () => {
  await client?.quit();
  await redis?.quit().catch(() => undefined);
});

describe('concurrency permit identity on a real Redis', () => {
  it('refuses a duplicate Production member and keeps its first owner token', async () => {
    const organizationKey = 'aihub:v1:test:collision:org';
    const member = 'permit:["org_collision","req_collision",null]';
    const ownerKey = `aihub:v1:test:collision-owner:${member}`;
    const firstOwner = 'owner-first';
    const secondOwner = 'owner-second';

    const first = await client.eval(
      ACQUIRE_CONCURRENCY_SCRIPT,
      2,
      organizationKey,
      ownerKey,
      '5',
      member,
      String(CONCURRENCY_STALE_LEASE_MS),
      firstOwner,
    );
    const second = await client.eval(
      ACQUIRE_CONCURRENCY_SCRIPT,
      2,
      organizationKey,
      ownerKey,
      '5',
      member,
      String(CONCURRENCY_STALE_LEASE_MS),
      secondOwner,
    );

    expect(first).toBe(1);
    expect(second).toBe(0);
    await expect(redis.zcard(organizationKey)).resolves.toBe(1);
    await expect(redis.get(ownerKey)).resolves.toBe(firstOwner);
  });

  it('refuses a duplicate Sandbox member in the shared sorted set', async () => {
    const organizationKey = 'aihub:v1:test:collision:sandbox-org';
    const sandboxKey = 'aihub:v1:test:collision:sandbox';
    const member = 'permit:["org_collision","req_sandbox_collision",null]';
    const ownerKey = `aihub:v1:test:collision-owner:${member}`;
    const firstOwner = 'sandbox-owner-first';

    const first = await client.eval(
      ACQUIRE_SANDBOX_CONCURRENCY_SCRIPT,
      3,
      organizationKey,
      sandboxKey,
      ownerKey,
      '5',
      '10',
      member,
      String(CONCURRENCY_STALE_LEASE_MS),
      firstOwner,
    );
    const second = await client.eval(
      ACQUIRE_SANDBOX_CONCURRENCY_SCRIPT,
      3,
      organizationKey,
      sandboxKey,
      ownerKey,
      '5',
      '10',
      member,
      String(CONCURRENCY_STALE_LEASE_MS),
      'sandbox-owner-second',
    );

    expect(first).toBe(1);
    expect(second).toBe(0);
    await expect(redis.zcard(organizationKey)).resolves.toBe(1);
    await expect(redis.zcard(sandboxKey)).resolves.toBe(1);
    await expect(redis.get(ownerKey)).resolves.toBe(firstOwner);
  });
});
