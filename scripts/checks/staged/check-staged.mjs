import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const SOURCE_FILE = /\.(?:m|c)?(?:ts|js)$/i;
const TYPESCRIPT_FILE = /\.(?:m|c)?ts$/i;
const JAVASCRIPT_FILE = /\.(?:m|c)?js$/i;

/** @param {string} output */
export function parseStagedPaths(output) {
  return output.split('\0').filter(Boolean);
}

/**
 * Builds the environment passed to spawned check commands. #1894: unsets keys
 * explicitly passed as undefined (such as REDIS_URL and DATABASE_URL for Jest)
 * so unit tests do not inherit live service connection strings from .env or shell.
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildStagedCommandEnv(options) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, GOMAXPROCS: '1' };
  if (options?.env) {
    for (const [key, val] of Object.entries(options.env)) {
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  return env;
}

/**
 * Keys declared in the repo-root `.env`. Bun auto-loads that file into this
 * process, and spawned commands inherit it; PATH is never stripped.
 * @returns {string[]}
 */
function localEnvKeys() {
  const envFile = resolve(repositoryRoot, '.env');
  if (!existsSync(envFile)) return [];
  return Object.keys(parseEnv(readFileSync(envFile, 'utf8'))).filter(
    (key) => key !== 'PATH',
  );
}

/** @param {string} command @param {string[]} args @param {{ env?: Record<string, string | undefined> }} [options] */
function runCommand(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: repositoryRoot,
    env: buildStagedCommandEnv(options),
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(`${command} failed: ${result.error.message}`);
    return 1;
  }

  return result.status ?? 1;
}

/** @typedef {(command: string, args: string[], options?: { env?: Record<string, string | undefined> }) => number} CommandRunner */
/** @param {{ stagedFiles: string[], runCommand?: CommandRunner }} options */
export function runStagedChecks({ stagedFiles, runCommand: run = runCommand }) {
  if (stagedFiles.length === 0) return 0;

  const sourceFiles = stagedFiles.filter((file) => SOURCE_FILE.test(file));
  const typescriptFiles = sourceFiles.filter((file) =>
    TYPESCRIPT_FILE.test(file),
  );
  const javascriptFiles = sourceFiles.filter((file) =>
    JAVASCRIPT_FILE.test(file),
  );
  let exitCode = 0;

  if (typescriptFiles.length > 0) {
    exitCode = run(process.execPath, [
      'lint',
      '--no-script',
      '--type-aware',
      '--threads=1',
      '--format=unix',
      '--tsconfig',
      'tsconfig.json',
      ...typescriptFiles,
    ]);
    if (exitCode !== 0) return exitCode;
  }

  if (javascriptFiles.length > 0) {
    // #2257: JavaScript staged files run the same type-aware rule set as
    // TypeScript, minus the typescript/no-unsafe-* family (assignment,
    // member-access, call, return, argument) and strict-boolean-expressions.
    // JavaScript files are outside the root tsconfig program (its include
    // lists only *.ts), so their imports resolve to the error type and the
    // unsafe rules cannot tell a real any from an unresolved import; the
    // same unresolved types read as `any` to strict-boolean-expressions.
    // The whole-repo lint resolves these files through the root program and
    // stays authoritative. Revisit: drop these exclusions when JavaScript
    // files enter the lint tsconfig program.
    exitCode = run(process.execPath, [
      'lint',
      '--no-script',
      '--type-aware',
      '--threads=1',
      '--format=unix',
      '--rule',
      'typescript/no-unsafe-assignment: off',
      '--rule',
      'typescript/no-unsafe-member-access: off',
      '--rule',
      'typescript/no-unsafe-call: off',
      '--rule',
      'typescript/no-unsafe-return: off',
      '--rule',
      'typescript/no-unsafe-argument: off',
      '--rule',
      'typescript/strict-boolean-expressions: off',
      ...javascriptFiles,
    ]);
    if (exitCode !== 0) return exitCode;
  }

  if (sourceFiles.length > 0) {
    // #1894: Bun auto-loads .env at startup, injecting dev services (REDIS_URL,
    // DATABASE_URL) and dev flags into process.env, which the Jest child
    // inherits. Inheriting REDIS_URL makes AppModule in HTTP/auth integration
    // suites open live Redis connections that hang during app.close(); dev
    // flags silently change the config defaults suites assert on. Strip every
    // .env key so the staged unit lane runs hermetically, like CI.
    const strippedKeys = new Set([
      'REDIS_URL',
      'DATABASE_URL',
      ...localEnvKeys(),
    ]);
    exitCode = run(
      process.execPath,
      [
        'x',
        'jest',
        '--findRelatedTests',
        '--coverage=false',
        '--passWithNoTests',
        '--runInBand',
        ...sourceFiles,
      ],
      {
        env: Object.fromEntries(
          [...strippedKeys].map((key) => [key, undefined]),
        ),
      },
    );
  }

  return exitCode;
}

function main() {
  const staged = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );

  if (staged.error || staged.status !== 0) {
    console.error(
      staged.error?.message ?? staged.stderr ?? 'git diff --cached failed',
    );
    return 1;
  }

  return runStagedChecks({ stagedFiles: parseStagedPaths(staged.stdout) });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main();
}
