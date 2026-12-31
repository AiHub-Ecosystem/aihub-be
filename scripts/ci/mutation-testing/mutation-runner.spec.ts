import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import strykerConfig from '../../../stryker.config.cjs';
import mutationRunner from './mutation-runner.cjs';

const { runMutationTests } = mutationRunner;

const MUTATION_TARGETS = [
  'src/modules/identity/api-keys/domain/api-key.ts',
  'src/modules/idempotency/application/idempotency-fingerprint.ts',
  'src/common/serialization/canonical-json.ts',
  'src/common/errors/error-code.ts',
  'src/common/errors/error-registry.ts',
  'src/common/security/opaque-token-issuer.ts',
  'src/modules/auth/shared/infrastructure/envelope-cipher.ts',
  'src/modules/gateway/graded-request/application/admit-graded-request.ts',
  'src/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter.ts',
  'src/modules/gateway/admission/application/shedding/shedding-policy.ts',
  'src/modules/gateway/admission/application/rate-limit-window.ts',
  'src/modules/gateway/admission/application/sandbox-dispatch-budget-policy.ts',
  'src/modules/metering/quota/application/quota-period.ts',
  'src/modules/auth/web-sessions/application/refresh/refresh-token-rotation-policy.ts',
  'src/modules/auth/mfa/application/mfa-policy.ts',
  'src/modules/identity/membership/application/organization-admission.ts',
  'src/modules/auth/rate-limit/application/auth-caller-group.ts',
  'src/modules/auth/email-delivery/application/send-policy/email-send-daily-budget.policy.ts',
  'src/downstream/model-text.ts',
  'src/modules/content-proxy/application/random-selection.ts',
  'src/common/security/end-user-id.ts',
  'src/common/errors/retry-jitter.ts',
];

describe('nightly mutation testing', () => {
  it('mutates the crypto core and all issue #2153 policies within the nightly budget', () => {
    const config = strykerConfig as {
      checkers: string[];
      coverageAnalysis: string;
      concurrency: number;
      incremental: boolean;
      incrementalFile: string;
      ignorePatterns: string[];
      jest: {
        config: {
          maxWorkers: number;
          testMatch: string[];
          workerIdleMemoryLimit: number | undefined;
        };
        configFile: string;
        enableFindRelatedTests: boolean;
      };
      mutate: readonly string[];
      reporters: string[];
      testRunner: string;
      tempDirName: string;
      thresholds: { break: number | null };
    };
    const workflow = readFileSync(
      resolve('.github/workflows/mutation-testing.yml'),
      'utf8',
    );
    const generateTypesStep = workflow.indexOf(
      'run: bun run generate:prisma-contract',
    );
    const mutationStep = workflow.indexOf('name: Run StrykerJS');

    expect(config.mutate.toSorted()).toEqual(MUTATION_TARGETS.toSorted());
    for (const target of MUTATION_TARGETS) {
      expect(existsSync(resolve(target))).toBe(true);
    }
    expect(config.incremental).toBe(true);
    expect(config.ignorePatterns).toContain('temp/**');
    expect(config.incrementalFile).toBe(
      'temp/mutation-testing/incremental.json',
    );
    expect(config.testRunner).toBe('jest');
    expect(config.jest).toMatchObject({
      configFile: 'jest.config.cjs',
      enableFindRelatedTests: true,
      config: {
        maxWorkers: 1,
        workerIdleMemoryLimit: undefined,
        testMatch: [
          '**/src/**/*.spec.ts',
          '**/test/**/*.spec.ts',
          '**/scripts/**/*.spec.ts',
        ],
      },
    });
    expect(config.checkers).toContain('typescript');
    expect(config.coverageAnalysis).toBe('off');
    expect(config.concurrency).toBe(4);
    expect(config.tempDirName).toBe('temp/stryker-mutation');
    expect(config.reporters).toEqual(expect.arrayContaining(['html', 'json']));
    expect(config.thresholds.break).toBe(95);
    expect(mutationStep).toBeGreaterThanOrEqual(0);
    expect(generateTypesStep).toBeGreaterThanOrEqual(0);
    expect(generateTypesStep).toBeLessThan(mutationStep);
    expect(workflow).toMatch(/^  schedule:/m);
    expect(workflow).not.toMatch(/^  pull_request:/m);
    expect(workflow).toContain('path: temp/mutation-testing/incremental.json');
    expect(workflow).toContain('timeout-minutes: 20');
    expect(workflow).toContain(
      'shard: [core, admission, dispatch, auth, boundaries]',
    );
    expect(workflow).toContain('AIHUB_MUTATION_SHARD: ${{ matrix.shard }}');
    expect(workflow).toContain('fail-fast: false');
  });

  it('partitions every target into exactly one nightly shard', () => {
    const targets = [
      'core',
      'admission',
      'dispatch',
      'auth',
      'boundaries',
    ].flatMap((shard): unknown =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ['-p', 'JSON.stringify(require("./stryker.config.cjs").mutate)'],
          {
            encoding: 'utf8',
            env: { ...process.env, AIHUB_MUTATION_SHARD: shard },
          },
        ),
      ),
    );
    expect(targets).toHaveLength(MUTATION_TARGETS.length);
    expect(new Set(targets).size).toBe(MUTATION_TARGETS.length);
    expect(targets).toEqual(expect.arrayContaining(MUTATION_TARGETS));
  });

  it('rejects an unknown shard before Stryker can silently skip the policies', () => {
    const result = spawnSync(
      process.execPath,
      ['-e', 'require("./stryker.config.cjs")'],
      {
        encoding: 'utf8',
        env: { ...process.env, AIHUB_MUTATION_SHARD: 'unknown' },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unknown mutation shard');
  });

  it('preserves the report without applying a second score gate', () => {
    const tempRoot = resolve('temp');
    const outputDir = join(tempRoot, `mutation-runner-${randomUUID()}`);
    const report = {
      mutationScore: 0,
      files: {
        [MUTATION_TARGETS[0]!]: {
          mutationScore: 0,
          mutants: [{ status: 'Survived' }],
        },
      },
    };
    let command: string | undefined;
    let args: string[] | undefined;
    let configuredOutputDir: string | undefined;

    mkdirSync(outputDir, { recursive: true });
    try {
      const exitCode = runMutationTests({
        outputDir,
        execute: (invocation) => {
          command = invocation.command;
          args = invocation.args;
          configuredOutputDir = invocation.env['AIHUB_MUTATION_OUTPUT_DIR'];
          writeFileSync(
            join(outputDir, 'mutation.json'),
            `${JSON.stringify(report)}\n`,
          );
          return { status: 0 };
        },
      });

      expect(command).toBe('bun');
      expect(args).toEqual(['run', 'stryker', 'run']);
      expect(configuredOutputDir).toBe(outputDir);
      expect(exitCode).toBe(0);
      expect(existsSync(join(outputDir, 'mutation.json'))).toBe(true);
      expect(
        JSON.parse(readFileSync(join(outputDir, 'mutation.json'), 'utf8')),
      ).toEqual(report);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
      if (readdirSync(tempRoot).length === 0) {
        rmdirSync(tempRoot);
      }
    }
  });
});
