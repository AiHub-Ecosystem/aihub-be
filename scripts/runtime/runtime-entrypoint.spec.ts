import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENTRYPOINT = join(__dirname, 'runtime-entrypoint.mjs');
const RUNTIME_CONNECTION_LOADER = join(
  __dirname,
  '../../dist/modules/secrets/infrastructure/runtime-connection.environment.js',
);

// The deploy log is the only place an operator sees why a container exited, so
// the entrypoint's failure line has to carry the cause. A bare "runtime
// configuration failed" is what sent a failed sandbox deploy back to the Vault
// runbook without ever naming the missing field.
describe('runtime entrypoint failure reporting', () => {
  it('names the cause instead of printing a bare failure line', () => {
    // A target that is neither dist/ nor scripts/ fails the dynamic import,
    // which exercises the same catch as a malformed secret file.
    const result = spawnSync(process.execPath, [ENTRYPOINT, 'package.json'], {
      encoding: 'utf8',
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('runtime configuration failed:');
  });

  // #2436: restore recovery runs operator commands in one-off containers
  // with every app slot fenced. The CLI target must run there without the
  // HTTP bootstrap ever loading, because only the bootstrap creates the
  // Nest application whose module init starts pollers and schedulers.
  it('runs CLI and contract signer targets without loading the HTTP bootstrap', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aihub-entrypoint-cli-'));
    try {
      const entrypointDirectory = join(directory, 'scripts', 'runtime');
      const cliDirectory = join(directory, 'scripts', 'cli');
      const signerDirectory = join(
        directory,
        'scripts',
        'runtime',
        'prisma-signer',
      );
      const loaderDirectory = join(
        directory,
        'dist',
        'modules',
        'secrets',
        'infrastructure',
      );
      mkdirSync(entrypointDirectory, { recursive: true });
      mkdirSync(cliDirectory, { recursive: true });
      mkdirSync(signerDirectory, { recursive: true });
      mkdirSync(loaderDirectory, { recursive: true });
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');

      const entrypoint = join(entrypointDirectory, 'runtime-entrypoint.mjs');
      const loaderLog = join(directory, 'loader-target.txt');
      const bootstrapMarker = join(directory, 'bootstrap-loaded.txt');
      copyFileSync(ENTRYPOINT, entrypoint);
      writeFileSync(
        join(loaderDirectory, 'runtime-connection.environment.js'),
        [
          "import { appendFileSync } from 'node:fs';",
          'export function loadRuntimeConnectionEnvironment(options) {',
          '  appendFileSync(process.env.AIHUB_FAKE_LOADER_LOG, options.target);',
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(loaderDirectory, 'runtime-tier.verification.js'),
        'export async function verifyRuntimeTier() {}',
      );
      writeFileSync(
        join(directory, 'dist', 'main.js'),
        [
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync(${JSON.stringify(bootstrapMarker)}, 'loaded');`,
        ].join('\n'),
      );
      writeFileSync(
        join(cliDirectory, 'cli.mjs'),
        "console.log('cli-target-ran');",
      );
      writeFileSync(
        join(signerDirectory, 'sign-database-contract.mjs'),
        "console.log('prisma-contract-signer-ran');",
      );

      const result = spawnSync(
        process.execPath,
        [entrypoint, 'scripts/cli/cli.mjs', 'identity:cache-purge'],
        {
          cwd: directory,
          encoding: 'utf8',
          env: { ...process.env, AIHUB_FAKE_LOADER_LOG: loaderLog },
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('cli-target-ran');
      expect(existsSync(bootstrapMarker)).toBe(false);
      expect(readFileSync(loaderLog, 'utf8')).toBe('operator');

      const signer = spawnSync(
        process.execPath,
        [
          entrypoint,
          'scripts/runtime/prisma-signer/sign-database-contract.mjs',
        ],
        {
          cwd: directory,
          encoding: 'utf8',
          env: { ...process.env, AIHUB_FAKE_LOADER_LOG: loaderLog },
        },
      );

      expect(signer.status).toBe(0);
      expect(signer.stdout).toContain('prisma-contract-signer-ran');
      expect(readFileSync(loaderLog, 'utf8')).toBe('operatoroperator');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('kills a scheduled command when its injected deadline expires', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aihub-entrypoint-timeout-'));
    try {
      const entrypointDirectory = join(directory, 'scripts', 'runtime');
      const loaderDirectory = join(
        directory,
        'dist',
        'modules',
        'secrets',
        'infrastructure',
      );
      mkdirSync(entrypointDirectory, { recursive: true });
      mkdirSync(loaderDirectory, { recursive: true });
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');

      const entrypoint = join(entrypointDirectory, 'runtime-entrypoint.mjs');
      const loader = join(loaderDirectory, 'runtime-connection.environment.js');
      const target = join(directory, 'hang.mjs');
      copyFileSync(ENTRYPOINT, entrypoint);
      writeFileSync(
        loader,
        'export function loadRuntimeConnectionEnvironment() {}',
      );
      writeFileSync(
        join(loaderDirectory, 'runtime-tier.verification.js'),
        'export async function verifyRuntimeTier() {}',
      );
      writeFileSync(target, 'setInterval(() => {}, 60_000);');

      const result = spawnSync(
        process.execPath,
        [entrypoint, '--timeout-seconds', '1', pathToFileURL(target).href],
        {
          encoding: 'utf8',
          timeout: 3000,
        },
      );

      expect(result.status).toBe(124);
      expect(result.stderr).toContain('scheduled command timed out after 1s');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /** Runs the entrypoint against stand-ins for the build, so no build is needed. */
  function runCliTarget(args: readonly string[], mountsConfigured: string) {
    const directory = mkdtempSync(join(tmpdir(), 'aihub-entrypoint-tier-'));
    try {
      const entrypointDirectory = join(directory, 'scripts', 'runtime');
      const cliDirectory = join(directory, 'scripts', 'cli');
      const loaderDirectory = join(
        directory,
        'dist',
        'modules',
        'secrets',
        'infrastructure',
      );
      mkdirSync(entrypointDirectory, { recursive: true });
      mkdirSync(cliDirectory, { recursive: true });
      mkdirSync(loaderDirectory, { recursive: true });
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      const entrypoint = join(entrypointDirectory, 'runtime-entrypoint.mjs');
      const tierLog = join(directory, 'tier-checked.txt');
      copyFileSync(ENTRYPOINT, entrypoint);
      writeFileSync(
        join(loaderDirectory, 'runtime-connection.environment.js'),
        'export function loadRuntimeConnectionEnvironment() {}',
      );
      writeFileSync(
        join(loaderDirectory, 'runtime-tier.verification.js'),
        [
          "import { appendFileSync } from 'node:fs';",
          'export async function verifyRuntimeTier() {',
          `  appendFileSync(${JSON.stringify(tierLog)}, 'checked');`,
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(cliDirectory, 'cli.mjs'),
        "console.log('cli-target-ran');",
      );

      const result = spawnSync(
        process.execPath,
        [entrypoint, 'scripts/cli/cli.mjs', ...args],
        {
          cwd: directory,
          encoding: 'utf8',
          env: {
            ...process.env,
            AIHUB_EVIDENCE_HOST_DIR_CONFIGURED: mountsConfigured,
            AIHUB_DEPLOY_DIR_CONFIGURED: mountsConfigured,
          },
        },
      );

      return { ...result, tierChecked: existsSync(tierLog) };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  // #2440: a dump capture reads a restored scratch copy, not a live tier, so
  // only that exact CLI invocation skips the tier check. Everything else,
  // including a dump check, keeps it.
  it.each([
    [['restore:evidence', '--capture', 'true', '--source', 'dump'], false],
    [['restore:evidence', '--source', 'dump'], true],
    [['restore:evidence', '--capture', 'true'], true],
    [['quota:reconcile'], true],
  ])('runs %j with the tier check skipped=%s', (args, tierCheckRuns) => {
    const result = runCliTarget(args, 'true');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('cli-target-ran');
    expect(result.tierChecked).toBe(tierCheckRuns);
  });

  it('fails closed when an evidence service lacks its host mounts', () => {
    const result = runCliTarget(['quota:reconcile'], '');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'restore:evidence requires AIHUB_EVIDENCE_HOST_DIR and AIHUB_DEPLOY_DIR',
    );
    expect(result.stdout).not.toContain('cli-target-ran');
  });
});

// The entrypoint loads the built runtime-connection module, so this runs only
// where a build exists, such as a local `bun run verify` after `bun run build`, and
// is skipped otherwise. The check that matters is running an operator command
// in a deployed container.
const withBuild = existsSync(RUNTIME_CONNECTION_LOADER)
  ? describe
  : describe.skip;

withBuild('runtime entrypoint argument forwarding', () => {
  it('hands the target its own arguments, without the target path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aihub-entrypoint-'));
    try {
      const target = join(directory, 'echo-args.mjs');
      writeFileSync(
        target,
        'console.log(JSON.stringify(process.argv.slice(2)));',
      );

      const result = spawnSync(
        process.execPath,
        [
          ENTRYPOINT,
          pathToFileURL(target).href,
          'avatar:sweep',
          '--dry-run',
          'true',
        ],
        { encoding: 'utf8' },
      );

      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual([
        'avatar:sweep',
        '--dry-run',
        'true',
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
