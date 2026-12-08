import type { Pool } from 'pg';

import { PostgresSandboxTrialRepository } from '@/modules/identity/sandbox-trial/infrastructure/postgres-sandbox-trial.repository';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';

describe('Postgres Sandbox trial issuance', () => {
  let pool: Pool;
  let client: IdentityFixtureClient;
  let repository: PostgresSandboxTrialRepository;
  let approvedMonth: string;

  beforeAll(() => {
    pool = createTestPool();
    client = createPostgresIdentityClient(testDatabaseUrl());
    repository = new PostgresSandboxTrialRepository(client);
  });

  afterAll(async () => {
    await client.close();
    await pool.end();
  });

  beforeEach(async () => {
    await resetIdentityTables(pool);
    await pool.query(
      "INSERT INTO organizations (id, name, entitlements) VALUES ('org_trial', 'Trial', ARRAY['writing']), ('org_trial_previous', 'Previous trial', ARRAY['writing'])",
    );
    const { rows } = await pool.query<{ month: string }>(
      "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM') AS month",
    );
    approvedMonth = rows[0]?.month ?? '';
  });

  function issue(group: string) {
    return repository.issue({
      organizationId: 'org_trial',
      approvedMonth,
      callerGroupHash: group,
    });
  }

  it('admits only one contender for the last rolling caller slot', async () => {
    const group = 'a'.repeat(64);
    await issue(group);
    await issue(group);
    await pool.query(
      "UPDATE api_keys SET status = 'revoked', revoked_at = clock_timestamp() WHERE organization_id = 'org_trial'",
    );

    const outcomes = await Promise.all([issue(group), issue(group)]);

    expect(outcomes.map(({ kind }) => kind).sort()).toEqual([
      'caller_limit',
      'issued',
    ]);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM api_keys WHERE trial_caller_group = $1',
      [group],
    );
    expect(rows).toEqual([{ count: 3 }]);
  });

  it('counts unused and revoked keys from a prior trial Organization toward the shared UTC month cap', async () => {
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name,
          allowed_environments, scopes, status, created_at, expires_at, trial_user_id, trial_caller_group)
       SELECT 'ak_seed_' || n, 'org_trial_previous', decode(lpad(to_hex(n), 64, '0'), 'hex'),
          'aihub_sandbox_seed', 'Seeded key', ARRAY['sandbox'], ARRAY['trial.restricted'], 'revoked',
          clock_timestamp(), clock_timestamp() + interval '1 hour', 'user-' || n, repeat('a', 64)
       FROM generate_series(1, 99) AS n`,
    );

    const outcomes = await Promise.all([
      issue('b'.repeat(64)),
      issue('c'.repeat(64)),
    ]);

    expect(outcomes.map(({ kind }) => kind).sort()).toEqual([
      'issued',
      'monthly_limit',
    ]);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM api_keys WHERE trial_user_id IS NOT NULL',
    );
    expect(rows).toEqual([{ count: 100 }]);
  });

  it('does not write a credential for a past approval month', async () => {
    approvedMonth = '2000-01';

    await expect(issue('a'.repeat(64))).resolves.toEqual({
      kind: 'not_approved',
    });
    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM api_keys',
    );
    expect(rows).toEqual([{ count: 0 }]);
  });
});
