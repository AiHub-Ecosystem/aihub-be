import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCli } from '../support/cli/cli-runner';

interface CliResult {
  readonly status: number;
  readonly stderr: string;
  readonly stdout: string;
}

describe('quota reconciliation CLI', () => {
  it('rejects an invalid month before opening infrastructure', async () => {
    const result = await runCli(['quota:reconcile', '--month', '2026-13'], {
      ...process.env,
      DATABASE_URL: '',
      REDIS_URL: '',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  }, 15_000);

  it('fails with an operational error when Redis is not configured', async () => {
    const result = await runCli(['quota:reconcile'], {
      ...process.env,
      DATABASE_URL: 'postgres://unused',
      REDIS_URL: '',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Command failed: REDIS_URL is required');
  });

  it('exits nonzero after repairing a later Organization when one key fails', async () => {
    const commandUrl = pathToFileURL(
      join(process.cwd(), 'src/cli/commands/usage/quota-reconcile.ts'),
    ).href;
    const builtPath = join(
      process.cwd(),
      'dist/cli/commands/usage/quota-reconcile.js',
    );
    const counterUrl = pathToFileURL(
      join(
        process.cwd(),
        'src/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter.ts',
      ),
    ).href;
    const cliUrl = pathToFileURL(
      join(process.cwd(), 'scripts/cli/cli.mjs'),
    ).href;
    const source = [
      "import { mock } from 'bun:test';",
      'const commandUrl = ' + JSON.stringify(commandUrl) + ';',
      'const command = await import(commandUrl);',
      'const run = command.runQuotaReconciliationCommand;',
      'const { RedisQuotaReconciliationCounter } = await import(' +
        JSON.stringify(counterUrl) +
        ');',
      'const values = new Map();',
      'const counter = new RedisQuotaReconciliationCounter({',
      "  get: async (key) => { if (key.includes(':org_b:')) throw Object.assign(new Error('synthetic key failure'), { name: 'ReplyError' }); return values.get(key) ?? null; },",
      "  set: async (key, value) => { values.set(key, value); return 'OK'; },",
      '  eval: async () => 0, quit: async () => undefined,',
      '});',
      'const replacement = { ...command, runQuotaReconciliationCommand: (input) => run({',
      "  ...input, databaseUrl: 'postgres://unused', redisUrl: 'redis://unused', now: new Date('2026-09-16T12:00:00.000Z'),",
      '}, async () => ({ counter, repository: {',
      '  close: async () => undefined,',
      "  list: async () => ['org_a', 'org_b', 'org_c'].map(organizationId => ({ organizationId, monthlyRequestQuota: 10, billableRequestCount: 3 })),",
      '} })) };',
      'mock.module(commandUrl, () => replacement);',
      'mock.module(' + JSON.stringify(builtPath) + ', () => replacement);',
      "process.argv = ['bun', 'scripts/cli/cli.mjs', 'quota:reconcile'];",
      'await import(' + JSON.stringify(cliUrl) + ');',
    ].join(String.fromCharCode(10));
    const result = await new Promise<CliResult>((resolve) => {
      execFile(
        'bun',
        ['--no-env-file', '--eval', source],
        {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: '', REDIS_URL: '' },
        },
        (error, stdout, stderr) => {
          resolve({
            status:
              error === null
                ? 0
                : typeof error.code === 'number'
                  ? error.code
                  : -1,
            stdout,
            stderr,
          });
        },
      );
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('quota reconciliation failed');
    const events: unknown[] = result.stdout
      .trim()
      .split(String.fromCharCode(10))
      .map((line): unknown => JSON.parse(line));
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'quota_reconciled',
        organization_id: 'org_c',
      }),
    );
    expect(events.at(-1)).toMatchObject({
      event: 'quota_reconcile_summary',
      reconciled: 2,
      failed: 1,
    });
  }, 15_000);
});
