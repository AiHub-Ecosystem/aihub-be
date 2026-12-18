import { type Pool as PgPool, Pool, type PoolClient } from 'pg';

import { UserIdentityResolver } from '@/modules/identity/user-assertions/application/user-identity-resolver';

import { createTestPool, testDatabaseUrlAsRole } from '../../shared/database';

const ORGANIZATION_A = 'org_identity_rls_a';
const ORGANIZATION_B = 'org_identity_rls_b';

let pool: PgPool;
let runtimePool: PgPool;
let readerPool: PgPool;

async function inTenant<T>(
  database: PgPool,
  organizationId: string,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('aihub.organization_id', $1, true)", [
      organizationId,
    ]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(() => {
  pool = createTestPool();
  runtimePool = new Pool({
    connectionString: testDatabaseUrlAsRole('aihub_production_runtime'),
    max: 1,
  });
  readerPool = new Pool({
    connectionString: testDatabaseUrlAsRole('aihub_sandbox_reader'),
  });
});

afterAll(async () => {
  await Promise.all([pool.end(), runtimePool.end(), readerPool.end()]);
});

beforeEach(async () => {
  await pool.query(
    'DELETE FROM organization_identity_configs WHERE organization_id = ANY($1::text[])',
    [[ORGANIZATION_A, ORGANIZATION_B]],
  );
  await pool.query('DELETE FROM organizations WHERE id = ANY($1::text[])', [
    [ORGANIZATION_A, ORGANIZATION_B],
  ]);
  await pool.query(
    `INSERT INTO organizations (id, name)
     VALUES ($1, 'Tenant A'), ($2, 'Tenant B')`,
    [ORGANIZATION_A, ORGANIZATION_B],
  );
  await pool.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url)
     VALUES ($1, 'https://oic-rls-a.test', 'https://oic-rls-a.test/jwks'),
            ($2, 'https://oic-rls-b.test', 'https://oic-rls-b.test/jwks')`,
    [ORGANIZATION_A, ORGANIZATION_B],
  );
});

describe('organization identity configuration row-level security', () => {
  it('enables one all-role policy without forcing it on the table owner', async () => {
    const table = await pool.query<{
      rowSecurity: boolean;
      forceRowSecurity: boolean;
    }>(`
      SELECT relrowsecurity AS "rowSecurity",
             relforcerowsecurity AS "forceRowSecurity"
      FROM pg_class
      WHERE oid = 'public.organization_identity_configs'::regclass
    `);
    expect(table.rows).toEqual([
      { rowSecurity: true, forceRowSecurity: false },
    ]);

    const policies = await pool.query<{
      command: string;
      roles: string[];
      usingExpression: string;
      checkExpression: string;
    }>(`
      SELECT cmd AS command,
             roles,
             qual AS "usingExpression",
             with_check AS "checkExpression"
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'organization_identity_configs'
    `);
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0]).toMatchObject({
      command: 'ALL',
      roles: '{public}',
    });
    expect(policies.rows[0]?.usingExpression).toContain(
      'aihub_current_organization()',
    );
    expect(policies.rows[0]?.checkExpression).toContain(
      'aihub_current_organization()',
    );
  });

  it('enforces the policy for non-owner request and Sandbox reader roles', async () => {
    const roles = await pool.query<{
      role: string;
      isSuperuser: boolean;
      bypassRls: boolean;
      ownsTable: boolean;
    }>(
      `
      SELECT role.rolname AS role,
             role.rolsuper AS "isSuperuser",
             role.rolbypassrls AS "bypassRls",
             relation.relowner = role.oid AS "ownsTable"
      FROM pg_roles AS role
      CROSS JOIN pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE role.rolname = ANY($1::name[])
        AND namespace.nspname = 'public'
        AND relation.relname = 'organization_identity_configs'
      ORDER BY role.rolname
    `,
      [['aihub_production_runtime', 'aihub_sandbox_reader']],
    );
    expect(roles.rows).toEqual([
      {
        role: 'aihub_production_runtime',
        isSuperuser: false,
        bypassRls: false,
        ownsTable: false,
      },
      {
        role: 'aihub_sandbox_reader',
        isSuperuser: false,
        bypassRls: false,
        ownsTable: false,
      },
    ]);
    await expect(
      runtimePool.query('SELECT current_user AS role'),
    ).resolves.toMatchObject({ rows: [{ role: 'aihub_production_runtime' }] });
    await expect(
      readerPool.query('SELECT current_user AS role'),
    ).resolves.toMatchObject({ rows: [{ role: 'aihub_sandbox_reader' }] });

    const readerRows = await inTenant(readerPool, ORGANIZATION_A, (client) =>
      client.query(
        `SELECT organization_id, status
         FROM organization_identity_configs
         ORDER BY organization_id`,
      ),
    );
    expect(readerRows.rows).toEqual([
      { organization_id: ORGANIZATION_A, status: 'active' },
    ]);
  });

  it('fails loud without a declared Organization and keeps resolution in outage mode', async () => {
    await expect(
      runtimePool.query(
        'SELECT organization_id FROM organization_identity_configs',
      ),
    ).rejects.toMatchObject({ code: '22023' });

    const emptyTableClient = await pool.connect();
    try {
      await emptyTableClient.query('BEGIN');
      await emptyTableClient.query('DELETE FROM organization_identity_configs');
      await emptyTableClient.query(
        "SELECT set_config('aihub.organization_id', '', true)",
      );
      await emptyTableClient.query('SET LOCAL ROLE aihub_production_runtime');
      await expect(
        emptyTableClient.query(
          'SELECT organization_id FROM organization_identity_configs',
        ),
      ).rejects.toMatchObject({ code: '22023' });
    } finally {
      await emptyTableClient.query('ROLLBACK');
      emptyTableClient.release();
    }

    const resolver = new UserIdentityResolver(
      {
        findActiveByOrganizationId: async () => {
          await runtimePool.query(
            'SELECT organization_id FROM organization_identity_configs',
          );
          return null;
        },
      },
      {
        verify: async () => {
          throw new Error('verification must not run');
        },
      },
    );
    await expect(
      resolver.resolve({
        organizationId: ORGANIZATION_A,
        value: 'student_456',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
  });

  it('filters omitted and forged organization predicates through the setting', async () => {
    const unfiltered = await inTenant(runtimePool, ORGANIZATION_A, (client) =>
      client.query<{ organization_id: string }>(
        'SELECT organization_id FROM organization_identity_configs ORDER BY organization_id',
      ),
    );
    expect(unfiltered.rows).toEqual([{ organization_id: ORGANIZATION_A }]);

    const forged = await inTenant(runtimePool, ORGANIZATION_A, (client) =>
      client.query<{ organization_id: string }>(
        'SELECT organization_id FROM organization_identity_configs WHERE organization_id = $1',
        [ORGANIZATION_B],
      ),
    );
    expect(forged.rows).toEqual([]);
  });

  it('rejects writes for another Organization', async () => {
    await expect(
      inTenant(runtimePool, ORGANIZATION_A, (client) =>
        client.query(
          `INSERT INTO organization_identity_configs
             (organization_id, issuer, jwks_url)
           VALUES ($1, 'https://forged.example.test', 'https://forged.example.test/jwks')`,
          [ORGANIZATION_B],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('does not carry a tenant setting across a reused pooled connection', async () => {
    const first = await runtimePool.connect();
    let backendPid: number | undefined;
    try {
      backendPid = (
        await first.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]?.pid;
      await first.query('BEGIN');
      await first.query(
        "SELECT set_config('aihub.organization_id', $1, true)",
        [ORGANIZATION_A],
      );
      await expect(
        first.query(
          'SELECT organization_id FROM organization_identity_configs',
        ),
      ).resolves.toMatchObject({ rows: [{ organization_id: ORGANIZATION_A }] });
      await first.query('COMMIT');
    } catch (error) {
      await first.query('ROLLBACK');
      throw error;
    } finally {
      first.release();
    }

    const reused = await runtimePool.connect();
    try {
      expect(backendPid).toEqual(expect.any(Number));
      await expect(
        reused.query(
          'SELECT organization_id FROM organization_identity_configs',
        ),
      ).rejects.toMatchObject({ code: '22023' });
      await reused.query('BEGIN');
      await reused.query(
        "SELECT set_config('aihub.organization_id', $1, true)",
        [ORGANIZATION_B],
      );
      const rows = await reused.query<{ organization_id: string }>(
        'SELECT organization_id FROM organization_identity_configs',
      );
      expect(rows.rows).toEqual([{ organization_id: ORGANIZATION_B }]);
      await reused.query('COMMIT');
      await expect(
        reused.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      ).resolves.toMatchObject({ rows: [{ pid: backendPid }] });
    } catch (error) {
      await reused.query('ROLLBACK');
      throw error;
    } finally {
      reused.release();
    }
  });
});
