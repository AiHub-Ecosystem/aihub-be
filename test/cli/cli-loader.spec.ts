import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { isRecord } from '@/common/is-record';

type Runner = (...args: readonly unknown[]) => unknown;

interface RunnerDescriptor {
  readonly builtPath: string;
  readonly sourcePath: string;
  readonly exportName: string;
  readonly unavailableMessage: string;
}

interface RunnerLoader {
  readonly loadCliRunner: (descriptor: RunnerDescriptor) => Promise<Runner>;
}

function isRunnerLoader(value: unknown): value is RunnerLoader {
  return isRecord(value) && typeof value['loadCliRunner'] === 'function';
}

const requireScript = createRequire(
  join(process.cwd(), 'test', 'cli', 'cli-loader.spec.ts'),
);
const loaderModule: unknown = requireScript(
  '../../scripts/cli/load-cli-runner.cjs',
);
if (!isRunnerLoader(loaderModule)) {
  throw new Error('generic CLI runner loader is unavailable');
}
const { loadCliRunner } = loaderModule;

async function withFixture<T>(
  callback: (directory: string) => Promise<T>,
): Promise<T> {
  const fixtureRoot = join(process.cwd(), 'temp');
  await mkdir(fixtureRoot, { recursive: true });
  const directory = await mkdtemp(join(fixtureRoot, 'aihub-cli-loader-'));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
    await rmdir(fixtureRoot).catch((error: unknown) => {
      if (
        !isRecord(error) ||
        (error['code'] !== 'ENOENT' && error['code'] !== 'ENOTEMPTY')
      ) {
        throw error;
      }
    });
  }
}

describe('loadCliRunner', () => {
  it('prefers the built runner and caches it per descriptor', async () => {
    await withFixture(async (directory) => {
      const builtPath = join(directory, 'runner.js');
      const sourcePath = join(directory, 'runner.ts');
      await writeFile(
        builtPath,
        "module.exports = { default: { run: () => 'built' } };",
      );
      await writeFile(sourcePath, "export const run = () => 'source';");
      const descriptor: RunnerDescriptor = {
        builtPath,
        sourcePath,
        exportName: 'run',
        unavailableMessage: 'runner is unavailable',
      };

      const first = await loadCliRunner(descriptor);
      const second = await loadCliRunner(descriptor);

      expect(first).toBe(second);
      expect(first()).toBe('built');
    });
  });

  it('uses the descriptor-specific unavailable message', async () => {
    await withFixture(async (directory) => {
      const builtPath = join(directory, 'runner.js');
      await writeFile(builtPath, 'module.exports = { default: null };');

      await expect(
        loadCliRunner({
          builtPath,
          sourcePath: join(directory, 'missing.ts'),
          exportName: 'run',
          unavailableMessage: 'usage report command is unavailable',
        }),
      ).rejects.toThrow('usage report command is unavailable');
    });
  });

  it('resolves delayed alias imports after loading a source runner', async () => {
    await withFixture(async (directory) => {
      const sourcePath = join(directory, 'runner.ts');
      await writeFile(
        sourcePath,
        `export async function run(value: unknown) {
          const { isRecord } = await import('@/common/is-record');
          return isRecord(value);
        }`,
      );
      const descriptor: RunnerDescriptor = {
        builtPath: join(directory, 'missing.js'),
        sourcePath,
        exportName: 'run',
        unavailableMessage: 'runner is unavailable',
      };
      const loaderPath = join(
        process.cwd(),
        'scripts',
        'cli',
        'load-cli-runner.cjs',
      );
      const script = `
        const { loadCliRunner } = require(${JSON.stringify(loaderPath)});
        const descriptor = ${JSON.stringify(descriptor)};
        loadCliRunner(descriptor).then(async (runner) => {
          console.log(JSON.stringify([
            await runner({}),
            await runner([]),
            runner === await loadCliRunner(descriptor),
          ]));
        });
      `;

      const { stdout } = await promisify(execFile)('node', ['-e', script]);

      expect(stdout.trim()).toBe('[true,false,true]');
    });
  }, 30_000);

  it('falls back to every TypeScript runner when built paths are absent', async () => {
    const loaderPath = join(
      process.cwd(),
      'scripts',
      'cli',
      'load-cli-runner.cjs',
    );
    const sourceRunners = [
      ['commands/avatar/avatar-recovery.ts', 'runAvatarRecoveryCommand'],
      ['commands/usage/billing-statement.ts', 'runBillingStatementCommand'],
      ['commands/usage/billing-statement.ts', 'runBillingAdjustCommand'],
      [
        'commands/organization/organization-api-key.ts',
        'runCreateOperatorApiKeyCommand',
      ],
      [
        'commands/organization/organization-api-key.ts',
        'runRevokeOperatorApiKeyCommand',
      ],
      [
        'commands/organization/organization-create.ts',
        'runCreateOrganizationCommand',
      ],
      ['commands/identity-config.ts', 'runSetIdentityConfigCommand'],
      [
        'commands/organization/organization-entitlement.ts',
        'runGrantOrganizationEntitlementCommand',
      ],
      [
        'commands/organization/organization-first-owner.ts',
        'runAttachFirstOwnerCommand',
      ],
      [
        'commands/organization/organization-identity-issuer-release.ts',
        'runReleaseOrganizationIdentityIssuerCommand',
      ],
      [
        'commands/organization/organization-terms.ts',
        'runSetOrganizationTermsCommand',
      ],
      [
        'commands/organization/organization-status.ts',
        'runOrganizationStatusCommand',
      ],
      ['commands/operation-suspension.ts', 'runOperationSuspensionCommand'],
      ['commands/operation-suspension.ts', 'isModelOperationId'],
      [
        'commands/usage/public-api-major-report.ts',
        'runPublicApiMajorReportCommand',
      ],
      ['commands/usage/quota-reconcile.ts', 'runQuotaReconciliationCommand'],
      ['commands/usage/quota-reconcile.ts', 'parseTargetMonth'],
      ['commands/redis-ttl-audit.ts', 'runRedisTtlAuditCommand'],
      ['commands/usage/usage-report.ts', 'runUsageReportCommand'],
      ['commands/users/user-account-closure.ts', 'runCloseUserAccountCommand'],
      ['commands/users/user-account-closure.ts', 'runEraseUserAccountCommand'],
      ['commands/users/user-account-status.ts', 'runDisableUserAccountCommand'],
      ['commands/users/user-account-status.ts', 'runRestoreUserAccountCommand'],
      [
        'commands/users/user-account-status.ts',
        'runRevokeAllRefreshSessionsCommand',
      ],
      [
        'commands/writing/writing-chart-revoke.ts',
        'runWritingChartRevokeCommand',
      ],
      ['sweeps/avatar-sweep.ts', 'runAvatarSweepCommand'],
      ['sweeps/idempotency-cleanup.ts', 'runIdempotencyCleanupCommand'],
      ['sweeps/notifications-sweep.ts', 'runNotificationsSweepCommand'],
      ['sweeps/registrations-sweep.ts', 'runRegistrationsSweepCommand'],
      [
        'sweeps/speaking-audio-upload-sweep.ts',
        'runSpeakingAudioUploadSweepCommand',
      ],
      ['sweeps/usage-prune.ts', 'runUsagePruneCommand'],
      [
        'sweeps/writing-chart-upload-sweep.ts',
        'runWritingChartUploadSweepCommand',
      ],
    ] as const;
    const descriptors = sourceRunners.map(([file, exportName]) => ({
      builtPath: join(process.cwd(), 'dist', 'missing-cli-runner.js'),
      sourcePath: join(process.cwd(), 'src', 'cli', file),
      exportName,
      unavailableMessage: 'runner is unavailable',
    }));
    const script = `
      const { loadCliRunner } = require(${JSON.stringify(loaderPath)});
      (async () => {
        const runners = [];
        for (const descriptor of ${JSON.stringify(descriptors)}) {
          runners.push(await loadCliRunner(descriptor));
        }
        console.log(runners.every((runner) => typeof runner === 'function'));
      })();
    `;

    const { stdout } = await promisify(execFile)('node', ['-e', script]);

    expect(stdout.trim()).toBe('true');
  }, 30_000);
});
