import { existsSync, writeSync } from 'node:fs';
import process from 'node:process';

const runtimeConnectionModule = new URL(
  '../../dist/modules/secrets/infrastructure/runtime-connection.environment.js',
  import.meta.url,
);
const runtimeTierModule = new URL(
  '../../dist/modules/secrets/infrastructure/runtime-tier.verification.js',
  import.meta.url,
);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} value @returns {value is (options: {env: NodeJS.ProcessEnv, target?: 'runtime' | 'operator'}) => void} */
function isRuntimeConnectionLoader(value) {
  return typeof value === 'function';
}

/** @param {unknown} value @returns {value is (env: NodeJS.ProcessEnv) => Promise<void>} */
function isRuntimeTierVerifier(value) {
  return typeof value === 'function';
}

/**
 * True only for `restore:evidence --capture true --source dump`: the one
 * invocation that reads a restored scratch copy instead of a live tier.
 * @param {string} target
 * @param {readonly string[]} args
 */
function isDumpEvidenceCapture(target, args) {
  const isEvidenceService =
    Object.hasOwn(process.env, 'AIHUB_EVIDENCE_HOST_DIR_CONFIGURED') ||
    Object.hasOwn(process.env, 'AIHUB_DEPLOY_DIR_CONFIGURED');
  const isEvidenceCommand =
    target === 'scripts/cli/cli.mjs' && args[1] === 'restore:evidence';
  if (!isEvidenceService && !isEvidenceCommand) {
    return false;
  }
  if (
    process.env.AIHUB_EVIDENCE_HOST_DIR_CONFIGURED !== 'true' ||
    process.env.AIHUB_DEPLOY_DIR_CONFIGURED !== 'true'
  ) {
    throw new Error(
      'restore:evidence requires AIHUB_EVIDENCE_HOST_DIR and AIHUB_DEPLOY_DIR',
    );
  }
  if (!isEvidenceCommand) return false;
  const option = (/** @type {string} */ name) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  };
  return (
    option('capture') === 'true' &&
    option('source') === 'dump' &&
    option('apply') !== 'true'
  );
}

async function main() {
  // Set only by the scheduled host wrapper; the API entrypoint has no deadline.
  const args = process.argv.slice(2);
  /** @type {number | undefined} */
  let timeoutSeconds;
  if (args[0] === '--timeout-seconds') {
    const rawTimeout = args[1];
    if (rawTimeout === undefined || !/^[1-9]\d*$/.test(rawTimeout)) {
      throw new Error('--timeout-seconds must be a positive integer');
    }
    const seconds = Number(rawTimeout);
    if (!Number.isSafeInteger(seconds) || seconds * 1000 > 2_147_483_647) {
      throw new Error('--timeout-seconds is out of range');
    }
    timeoutSeconds = seconds;
    args.splice(0, 2);
  }
  if (timeoutSeconds !== undefined) {
    const timeout = setTimeout(() => {
      writeSync(2, `scheduled command timed out after ${timeoutSeconds}s\n`);
      process.exit(124);
    }, timeoutSeconds * 1000);
    timeout.unref();
  }

  const target = args[0] ?? 'dist/main.js';
  const connectionTarget =
    target === 'scripts/cli/migrate.mjs' ||
    target === 'scripts/cli/cli.mjs' ||
    target === 'scripts/runtime/prisma-signer/sign-database-contract.mjs'
      ? 'operator'
      : 'runtime';

  if (!existsSync(runtimeConnectionModule)) {
    throw new Error('runtime connection loader is unavailable');
  }

  const runtimeConnection = /** @type {unknown} */ (
    await import(runtimeConnectionModule.href)
  );
  const defaultExport = isRecord(runtimeConnection)
    ? runtimeConnection.default
    : undefined;
  const directLoader = isRecord(runtimeConnection)
    ? runtimeConnection.loadRuntimeConnectionEnvironment
    : undefined;
  const defaultLoader = isRecord(defaultExport)
    ? defaultExport.loadRuntimeConnectionEnvironment
    : undefined;
  const loadRuntimeConnectionEnvironment = isRuntimeConnectionLoader(
    directLoader,
  )
    ? directLoader
    : isRuntimeConnectionLoader(defaultLoader)
      ? defaultLoader
      : undefined;
  if (loadRuntimeConnectionEnvironment === undefined) {
    throw new Error('runtime connection loader is unavailable');
  }
  loadRuntimeConnectionEnvironment({
    env: process.env,
    target: connectionTarget,
  });

  // Every deployed process passes here (API, migrations, operator commands),
  // so a wrong declared Runtime tier stops before the target starts any
  // background worker against the other tier's data (ADR-0243).
  //
  // One narrow exception (#2440): a dump capture of restore evidence
  // deliberately reads a restored scratch copy of the dump, which is neither
  // tier's live database. The command itself proves the connection is the
  // named --scratch-database (a restore/scratch name), reads no live Redis and
  // requires the held fence, so only that exact CLI invocation skips the tier
  // check; every other command keeps it.
  if (!isDumpEvidenceCapture(target, args)) {
    if (!existsSync(runtimeTierModule)) {
      throw new Error('runtime tier verifier is unavailable');
    }
    const runtimeTier = /** @type {unknown} */ (
      await import(runtimeTierModule.href)
    );
    const verifyRuntimeTier = isRecord(runtimeTier)
      ? (runtimeTier.verifyRuntimeTier ??
        (isRecord(runtimeTier.default)
          ? runtimeTier.default.verifyRuntimeTier
          : undefined))
      : undefined;
    if (!isRuntimeTierVerifier(verifyRuntimeTier)) {
      throw new Error('runtime tier verifier is unavailable');
    }
    await verifyRuntimeTier(process.env);
  }

  args.shift();
  // The target sees its own arguments: `runtime-entrypoint.mjs scripts/cli/cli.mjs
  // avatar:sweep` must reach the CLI as `avatar:sweep`, not as the path of the
  // script being run. Nothing else forwards arguments, so this is how an
  // operator command gets the runtime secrets inside a deployed container.
  process.argv.splice(2, process.argv.length - 2, ...args);

  const targetUrl = new URL(
    target.startsWith('dist/') || target.startsWith('scripts/')
      ? `../../${target}`
      : target,
    import.meta.url,
  );
  await import(targetUrl.href);
}

main().catch((error) => {
  // The message is what an operator reads in the deploy log, so it has to name
  // the failing field or file. "runtime configuration failed" on its own sent
  // every failed sandbox deploy back to the Vault runbook.
  console.error(
    `runtime configuration failed: ${error instanceof Error ? error.message : typeof error === 'string' ? error : ''}`,
  );
  process.exitCode = 1;
});
