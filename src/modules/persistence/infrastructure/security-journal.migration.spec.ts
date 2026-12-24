import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(__dirname, '../../../../');

async function read(relative: string): Promise<string> {
  return readFile(join(root, relative), 'utf8');
}

describe('security_journal runtime privileges', () => {
  it('ships the insert-only revoke for both runtime roles in the migration and provisioning', async () => {
    const migration = await read(
      'prisma/migrations/0117_security_journal/migration.sql',
    );
    const provisioning = await read('ops/postgres/provision-roles.sql');

    for (const role of ['aihub_production_runtime', 'aihub_sandbox_runtime']) {
      expect(migration).toContain(
        `REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON security_journal FROM ${role}`,
      );
      expect(provisioning).toContain(
        `REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM ${role}`,
      );
    }
  });
});
