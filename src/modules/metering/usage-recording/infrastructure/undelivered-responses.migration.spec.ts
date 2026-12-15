import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(__dirname, '../../../../../');

async function read(relative: string): Promise<string> {
  return readFile(join(root, relative), 'utf8');
}

describe('undelivered responses durable shape (#406)', () => {
  it('creates the append-only table keyed by request id with retention indexes', async () => {
    const migration = await read(
      'prisma/migrations/0099_undelivered_responses/migration.sql',
    );

    expect(migration).toContain('CREATE TABLE public.undelivered_responses');
    expect(migration).toContain('request_id      text PRIMARY KEY');
    expect(migration).toContain('organization_id text NOT NULL');
    expect(migration).toContain('operation       text NOT NULL');
    expect(migration).toContain('undelivered_org_time_idx');
    expect(migration).toContain('undelivered_created_brin');
    expect(migration).toContain('prune_expired_undelivered_responses');
    expect(migration).toContain('SECURITY DEFINER');
  });

  it('revokes update and delete from both runtime roles', async () => {
    const provisioning = await read('ops/postgres/provision-roles.sql');

    expect(provisioning).toContain(
      'REVOKE UPDATE, DELETE, TRUNCATE ON public.undelivered_responses FROM aihub_production_runtime',
    );
    expect(provisioning).toContain(
      'REVOKE UPDATE, DELETE, TRUNCATE ON public.undelivered_responses FROM aihub_sandbox_runtime',
    );
  });

  it('records request completion and bytes sent in the shared access log format', async () => {
    const logFormat = await read('ops/nginx/00-aihub-log-format.conf');

    expect(logFormat).toContain(
      '"request_completion":$aihub_request_completion',
    );
    expect(logFormat).toContain(
      'map $request_completion $aihub_request_completion',
    );
    expect(logFormat).toContain('"bytes_sent":$bytes_sent');
  });
});
