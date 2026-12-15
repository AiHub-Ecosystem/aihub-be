import { apiKeyLookupBudgetKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  IDENTITY_CACHE_PURGE_PATTERNS,
  type IdentityCachePurgeClient,
  runIdentityCachePurgeCommand,
} from './identity-cache-purge';

class FakeRedis implements IdentityCachePurgeClient {
  readonly values = new Set<string>();
  closed = false;

  constructor(keys: readonly string[]) {
    for (const key of keys) this.values.add(key);
  }

  async scan(
    cursor: string,
    pattern: string,
  ): Promise<readonly [string, readonly string[]]> {
    const prefix = pattern.slice(0, -1);
    const keys = [...this.values].filter((key) => key.startsWith(prefix));
    return [cursor === '0' ? '0' : cursor, keys];
  }

  async del(keys: readonly string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.values.delete(key)) deleted += 1;
    }
    return deleted;
  }

  async quit(): Promise<void> {
    this.closed = true;
  }
}

const HASH = 'a'.repeat(64);

describe('runIdentityCachePurgeCommand', () => {
  it('deletes only identity cache keys and keeps quota, rate and BullMQ keys', async () => {
    const redis = new FakeRedis([
      `aihub:v1:key:${HASH}`,
      `aihub:v1:key:miss:${HASH}`,
      `aihub:v1:key:tombstone:${HASH}`,
      apiKeyLookupBudgetKey(),
      'aihub:v1:jwks:org_acme:1:0',
      'aihub:v1:jwks-generation:org_acme',
      'aihub:v1:jwks-refresh:org_acme',
      'aihub:v1:quota:org_acme:2026-12',
      'aihub:v1:rl:auth:login_email:203.0.113.10',
      'aihub:v1:authfail:203.0.113.10',
      'bull:grading:1',
    ]);
    const lines: string[] = [];

    const summary = await runIdentityCachePurgeCommand({
      redisUrl: 'redis://unused',
      client: redis,
      emit: (l) => lines.push(l),
    });

    expect(summary).toEqual({ deleted: 6 });
    expect([...redis.values].sort()).toEqual([
      'aihub:v1:authfail:203.0.113.10',
      'aihub:v1:key:lookup-budget',
      'aihub:v1:quota:org_acme:2026-12',
      'aihub:v1:rl:auth:login_email:203.0.113.10',
      'bull:grading:1',
    ]);
    expect(redis.closed).toBe(true);
    expect(lines[0]).toContain('"event":"identity_cache_purge"');
  });

  it('purges exactly the identity cache prefixes', () => {
    expect(IDENTITY_CACHE_PURGE_PATTERNS).toEqual([
      'aihub:v1:key:*',
      'aihub:v1:jwks:*',
      'aihub:v1:jwks-generation:*',
      'aihub:v1:jwks-refresh:*',
    ]);
  });

  it('requires REDIS_URL', async () => {
    await expect(
      runIdentityCachePurgeCommand({ redisUrl: ' ' }),
    ).rejects.toThrow('REDIS_URL is required');
  });
});
