import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { apiKeyCacheKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';

import {
  createSandboxTestRedis,
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrlForRequestRole,
} from '../shared/database';

const ROOT = join(__dirname, '../../..');

// `scripts/cli/cli.mjs` loads its API-key generator and command runners from the
// build, and runs `main()` the moment it is imported, so nothing but a real
// process can exercise it. That left `key:create` broken for a stretch with no
// test noticing. CI builds before this lane; a bare local run skips instead of
// failing on a missing build.
const BUILT = [
  'dist/modules/identity/api-keys/domain/api-key.js',
  'dist/cli/commands/organization/organization-api-key.js',
].every((path) => existsSync(join(ROOT, path)));
const withBuild = BUILT ? describe : describe.skip;

let pool: Pool;

beforeAll(() => {
  pool = createTestPool();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query('UPDATE operator_redis_failures SET total = 0');
});

function cli(...args: string[]) {
  return runCli({ REDIS_URL: '' }, args);
}

function runCli(extraEnv: Record<string, string>, args: string[]) {
  const result = spawnSync(process.execPath, ['scripts/cli/cli.mjs', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      DATABASE_URL: testDatabaseUrlForRequestRole(),
      CONTROL_PLANE_DATABASE_URL: testDatabaseUrlForRequestRole(),
      // Empty unless a test passes its own, so a revocation reports an unset
      // cache instead of reaching a Redis this lane does not own.
      ...extraEnv,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

async function seedOperator(username: string): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [id, username],
  );
  return id;
}

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  return (await pool.query<Record<string, unknown>>(sql)).rows;
}

withBuild('operator CLI against PostgreSQL', () => {
  async function organization(): Promise<string> {
    const created = cli(
      'org:create',
      '--name',
      'Acme',
      '--entitlements',
      'writing',
    );
    console.error(
      'CREATED STATUS',
      created.status,
      'STDERR:',
      created.stderr,
      'STDOUT:',
      created.stdout,
    );
    expect(created.status).toBe(0);
    expect(created.stdout).toMatch(/^org_[0-9A-HJKMNP-TV-Z]{26}$/);
    return created.stdout;
  }

  it('issues a key, records it with the operator as actor, and prints the raw key once', async () => {
    const operatorId = await seedOperator('ops-alice');
    const organizationId = await organization();

    const created = cli(
      'key:create',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
      '--name',
      'Prod backend',
      '--scopes',
      'writing.grade',
      '--envs',
      'production',
    );

    console.error(
      'CREATED STATUS',
      created.status,
      'STDERR:',
      created.stderr,
      'STDOUT:',
      created.stdout,
    );
    expect(created.status).toBe(0);
    expect(created.stdout).toMatch(/^aihub_prod_[A-Za-z0-9]{43}$/);
    expect(await rows('SELECT status FROM api_keys')).toEqual([
      { status: 'active' },
    ]);
    const events = await rows(
      'SELECT action, actor_user_account_id, detail FROM organization_audit_events',
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'api_key.created',
      actor_user_account_id: operatorId,
    });
    expect(JSON.stringify(events)).not.toContain(created.stdout);
  });

  it('releases and disables an issuer with an operator audit event', async () => {
    const operatorId = await seedOperator('ops-alice');
    const organizationId = await organization();
    await pool.query(
      `INSERT INTO organization_identity_configs
         (organization_id, issuer, jwks_url, allowed_algorithms,
          max_assertion_ttl_seconds)
       VALUES ($1, 'https://acme.edu', 'https://acme.edu/jwks.json',
          ARRAY['RS256'], 300)`,
      [organizationId],
    );

    const result = cli(
      'identity:release',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
    );

    expect(result.status).toBe(0);
    expect(
      await pool.query(
        `SELECT issuer_claimed, status FROM organization_identity_configs
       WHERE organization_id = $1`,
        [organizationId],
      ),
    ).toMatchObject({
      rows: [{ issuer_claimed: false, status: 'disabled' }],
    });
    expect(
      await pool.query(
        `SELECT action, actor_user_account_id, detail
       FROM organization_audit_events WHERE organization_id = $1`,
        [organizationId],
      ),
    ).toMatchObject({
      rows: [
        {
          action: 'organization.identity_issuer_released',
          actor_user_account_id: operatorId,
          detail: { issuer: 'https://acme.edu' },
        },
      ],
    });
  });

  it('revokes a key once, records one event, and succeeds again without a second', async () => {
    await seedOperator('ops-alice');
    const organizationId = await organization();
    cli(
      'key:create',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
      '--name',
      'k',
      '--envs',
      'production',
    );
    const [key] = await rows('SELECT id FROM api_keys');
    const keyId = String(key?.['id']);

    const first = cli('key:revoke', '--key', keyId, '--actor', 'ops-alice');
    const repeat = cli('key:revoke', '--key', keyId, '--actor', 'ops-alice');

    expect(first.status).toBe(0);
    expect(repeat.status).toBe(0);
    expect(await rows('SELECT status FROM api_keys')).toEqual([
      { status: 'revoked' },
    ]);
    expect(
      await rows(
        "SELECT 1 FROM organization_audit_events WHERE action = 'api_key.revoked'",
      ),
    ).toHaveLength(1);
  });

  it('persists failed cache purges across separate revoke processes', async () => {
    await seedOperator('ops-alice');
    const organizationId = await organization();
    cli(
      'key:create',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
      '--name',
      'k',
      '--envs',
      'production',
    );
    const [key] = await rows('SELECT id FROM api_keys');
    const keyId = String(key?.['id']);

    const first = runCli({ REDIS_URL: 'redis://127.0.0.1:1' }, [
      'key:revoke',
      '--key',
      keyId,
      '--actor',
      'ops-alice',
    ]);
    const repeat = runCli({ REDIS_URL: 'redis://127.0.0.1:1' }, [
      'key:revoke',
      '--key',
      keyId,
      '--actor',
      'ops-alice',
    ]);

    expect(first.status).toBe(0);
    expect(repeat.status).toBe(0);
    expect(first.stderr).toContain('could not purge the identity cache');
    expect(first.stderr).not.toContain('could not be persisted for monitoring');
    expect(
      await rows(
        `SELECT seam, total::text AS total FROM operator_redis_failures
         WHERE seam = 'api_key_cache_invalidation_revoke'`,
      ),
    ).toEqual([{ seam: 'api_key_cache_invalidation_revoke', total: '2' }]);
    expect(await rows('SELECT status FROM api_keys')).toEqual([
      { status: 'revoked' },
    ]);
  });

  it('previews, applies and repeats a change of commercial terms', async () => {
    await seedOperator('ops-alice');
    const organizationId = await organization();
    cli(
      'key:create',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
      '--name',
      'k',
      '--envs',
      'production',
    );
    const [key] = await rows(
      "SELECT encode(key_hash, 'hex') AS hash FROM api_keys",
    );
    const cacheKey = apiKeyCacheKey(String(key?.['hash']));
    const terms = () =>
      rows(`SELECT entitlements, rate_limit_rpm, max_concurrent,
                   monthly_request_quota, hard_stop_on_quota
            FROM organizations`);
    const command = [
      'org:set-terms',
      '--org',
      organizationId,
      '--actor',
      'ops-alice',
      '--monthly-quota',
      '1000',
      '--hard-stop',
      'true',
    ];
    const redis = createSandboxTestRedis();
    if (redis.status !== 'ready') {
      await new Promise((resolve) => redis.once('ready', resolve));
    }
    try {
      await redis.set(cacheKey, 'stale');
      const before = await terms();

      const preview = cli(...command, '--dry-run', 'true');
      expect(preview.status).toBe(0);
      expect(await terms()).toEqual(before);
      expect(await redis.get(cacheKey)).toBe('stale');

      const applied = runCli({ REDIS_URL: sandboxTestRedisUrl() }, command);
      expect(applied.status).toBe(0);
      expect(applied.stdout).toContain('monthly_request_quota: none -> 1000');
      expect(applied.stdout).toContain('hard_stop_on_quota: false -> true');
      expect(applied.stdout).toContain(
        'Purged the identity cache of 1 API keys',
      );
      expect(await redis.get(cacheKey)).toBeNull();
      expect(await terms()).toEqual([
        {
          ...before[0],
          monthly_request_quota: 1000,
          hard_stop_on_quota: true,
        },
      ]);

      const repeat = cli(...command);
      expect(repeat.status).toBe(0);
      expect(repeat.stdout).toContain('nothing was recorded');
      expect(repeat.stdout).toContain('may take up to 60 seconds');
      expect(
        await rows(`SELECT detail FROM organization_audit_events
                    WHERE action = 'organization.terms_changed'`),
      ).toEqual([
        { detail: { terms: ['monthly_request_quota', 'hard_stop_on_quota'] } },
      ]);
    } finally {
      await redis.del(cacheKey);
      redis.disconnect();
    }
  });

  // quota:reconcile failed on production against a remote Redis and then never
  // exited. Locally Redis answers inside the old 100 ms limit, so this guards
  // the happy path and the exit, not the timeout itself.
  it('reconciles a quota into Redis and exits', async () => {
    const organizationId = await organization();
    await pool.query('UPDATE organizations SET monthly_request_quota = 100');
    const month = new Date().toISOString().slice(0, 7);
    const key = `aihub:v1:quota:${organizationId}:${month}`;
    const redis = createSandboxTestRedis();
    if (redis.status !== 'ready') {
      await new Promise((resolve) => redis.once('ready', resolve));
    }
    try {
      await redis.del(key);

      const result = runCli({ REDIS_URL: sandboxTestRedisUrl() }, [
        'quota:reconcile',
      ]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('"event":"quota_reconciled"');
      expect(await redis.get(key)).toBe('0');
    } finally {
      await redis.del(key);
      redis.disconnect();
    }
  });

  it.each([
    [
      'no actor',
      ['key:create', '--org', 'org_x', '--name', 'k', '--envs', 'production'],
    ],
    [
      'an unknown actor',
      [
        'key:create',
        '--org',
        'org_x',
        '--actor',
        'nobody',
        '--name',
        'k',
        '--envs',
        'production',
      ],
    ],
    [
      'an unknown key',
      ['key:revoke', '--key', 'ak_nope', '--actor', 'ops-alice'],
    ],
    [
      'terms for an unknown Organization',
      [
        'org:set-terms',
        '--org',
        'org_x',
        '--actor',
        'ops-alice',
        '--monthly-quota',
        '10',
      ],
    ],
    [
      'an entitlement the catalog does not publish',
      [
        'org:set-terms',
        '--org',
        'org_x',
        '--actor',
        'ops-alice',
        '--entitlements',
        'admin',
      ],
    ],
    ['an unknown command', ['key:frobnicate']],
  ])('refuses %s as a usage error and writes nothing', async (_, args) => {
    await seedOperator('ops-alice');

    const result = cli(...args);

    expect(result.status).toBe(2);
    expect(await rows('SELECT 1 FROM api_keys')).toEqual([]);
    expect(await rows('SELECT 1 FROM organization_audit_events')).toEqual([]);
  });
});
