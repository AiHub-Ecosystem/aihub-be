'use strict';
/**
 * Runs the gates that touch nothing but the repository side by side, so
 * `bun run verify` runs independent repository checks with bounded concurrency.
 *
 * Measured 2026-10-21 on a 12-core developer machine: each member costs
 * 1,1-2,6 s sequentially, and a gate whose real work is a repo-wide scan still
 * takes 1,1 s, which is essentially the package manager plus Node starting up. The set is
 * 20,6 s run one after another.
 *
 * Keep memory available for the host and run the architecture check alone:
 * its dependency graph can exceed twice the allowance for a light gate.
 *
 * Output is buffered per member and printed in declared order, never
 * interleaved. A failure is reported under a single `$ bun run <gate>` marker for
 * the first gate that failed, because that is the line `verify:summary` scans
 * backwards from the `error: script` line to name the failing step; without the marker the
 * summary would blame this batch instead of the gate inside it.
 */

const childProcess = /** @type {typeof import('node:child_process')} */ (
  require('node:child_process')
);
const { spawn } = childProcess;
const os = require('node:os');

const BYTES_PER_CHILD = 256 * 1024 * 1024;
const HOST_HEADROOM = 2 * BYTES_PER_CHILD;
const MAX_CONCURRENCY = 3;

/** @typedef {{code: number, output: string}} GateResult */
/** @typedef {{index: number, gate: string, code: number, output: string}} CompletedGate */
/** @typedef {{gates?: string[], freeBytes?: number, run?: (gate: string) => Promise<Partial<GateResult> | null | undefined>, log?: (line: string) => void, error?: (line: string) => void}} RunBatchOptions */
/** @typedef {{exitCode: number, concurrency: number, peakInFlight: number, failed: string[]}} BatchResult */

/**
 * Gates with no output, artifact, or ordering dependency on each other.
 * Verification checks share the same bounded pool as the repository-only gates.
 */
const BATCHED_GATES = [
  'check:imports',
  'check:migrations',
  'check:data-dictionary',
  'check:file-size',
  'check:bun-toolchain',
  'check:domain-globals',
  'check:deprecation',
  'check:tenant-global',
  'check:data-ownership',
  'check:migration-exemptions',
  'validate:openapi',
  'test:capacity-benchmark',
  'test:check-changed',
  'test:issue-triage',
  'test:lint-staged',
  'test:bun-toolchain',
  'test:check-staged',
  'check:doc-drift',
  'test:doc-drift',
  'check:log-redaction',
  'test:log-redaction',
  'check:declaration-registry',
  'check:tmp-scratch',
  'test:tmp-scratch',
  'check:marker-ledger',
  'test:marker-ledger',
  'test:provider-contract-refresh',
];

const VERIFY_GATES = [
  'format:check',
  'arch-check',
  'check:app-errors',
  'check:nginx-headers',
  'check:folder-entries',
  ...BATCHED_GATES,
];

/** @param {{freeBytes?: number}} [options] @returns {number} */
function concurrencyFor({ freeBytes } = {}) {
  if (
    freeBytes === undefined ||
    !Number.isFinite(freeBytes) ||
    freeBytes <= 0
  ) {
    return 1;
  }
  return Math.min(
    MAX_CONCURRENCY,
    Math.max(1, Math.floor((freeBytes - HOST_HEADROOM) / BYTES_PER_CHILD)),
  );
}

/** A gate name is a declared script name, never free text. */
const GATE_NAME = /^[A-Za-z0-9:_-]+$/;

/** @param {string} gate @returns {Promise<GateResult>} */
async function runGate(gate) {
  if (!GATE_NAME.test(gate)) {
    return Promise.resolve({
      code: 1,
      output: `${gate}: refused, not a gate name\n`,
    });
  }
  return new Promise((resolve) => {
    // `bun` is a real executable on every platform, so no shell is involved and
    // the gate name, checked above, is a plain argument.
    const child = spawn('bun', ['run', gate], { cwd: process.cwd() });
    let output = '';
    child.stdout.on('data', (/** @type {Buffer | string} */ chunk) => {
      output += typeof chunk === 'string' ? chunk : chunk.toString();
    });
    child.stderr.on('data', (/** @type {Buffer | string} */ chunk) => {
      output += typeof chunk === 'string' ? chunk : chunk.toString();
    });
    child.on('error', (error) =>
      resolve({ code: 1, output: `${gate}: ${error.message}\n` }),
    );
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

/** @param {RunBatchOptions} [options] @returns {Promise<BatchResult>} */
async function runBatch({
  gates = process.argv.includes('--verify') ? VERIFY_GATES : BATCHED_GATES,
  freeBytes = os.freemem(),
  run = runGate,
  log = (...args) => console.log(...args),
  error = (...args) => console.error(...args),
} = {}) {
  const concurrency = concurrencyFor({ freeBytes });
  /** @type {CompletedGate[]} */
  const completed = [];
  let next = 0;
  let inFlight = 0;
  let peakInFlight = 0;

  /** @param {number} index */
  const execute = async (index) => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      const result = await run(gates[index]);
      completed.push({
        index,
        gate: gates[index],
        code: result?.code ?? 1,
        output: result?.output ?? '',
      });
    } catch (cause) {
      completed.push({
        index,
        gate: gates[index],
        code: 1,
        output: `${gates[index]}: ${
          cause instanceof Error
            ? cause.message
            : typeof cause === 'string'
              ? cause
              : typeof cause === 'number' ||
                  typeof cause === 'boolean' ||
                  typeof cause === 'bigint' ||
                  typeof cause === 'symbol'
                ? String(cause)
                : ''
        }\n`,
      });
    } finally {
      inFlight -= 1;
    }
  };

  /** @type {number[]} */
  const parallel = [];
  for (const [index, gate] of gates.entries()) {
    if (gate === 'arch-check') await execute(index);
    else parallel.push(index);
  }
  const worker = async () => {
    while (next < parallel.length) await execute(parallel[next++]);
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, parallel.length) }, async () =>
      worker(),
    ),
  );

  const finished = completed.sort((left, right) => left.index - right.index);
  const failures = finished.filter((result) => result.code !== 0);

  if (failures.length === 0) {
    for (const result of finished) log(`check:batch: ${result.gate} ok`);
    log(
      `check:batch: ${finished.length} gates passed, ${concurrency} concurrent`,
    );
    return { exitCode: 0, concurrency, peakInFlight, failed: [] };
  }

  // One marker only, and it names the first gate that failed in declared order.
  const [first, ...rest] = failures;
  error(`$ bun run ${first.gate}`);
  for (const line of first.output.replace(/\r?\n$/, '').split(/\r?\n/))
    error(line);
  for (const failure of rest) error(`check:batch: also failed ${failure.gate}`);
  error(`check:batch: ${failures.length} of ${finished.length} gates failed`);

  return {
    exitCode: 1,
    concurrency,
    peakInFlight,
    failed: failures.map((failure) => failure.gate),
  };
}

if (require.main === module) {
  const main = async () => {
    process.exitCode = (await runBatch()).exitCode;
  };
  void main();
}

module.exports = {
  BATCHED_GATES,
  VERIFY_GATES,
  MAX_CONCURRENCY,
  BYTES_PER_CHILD,
  concurrencyFor,
  runBatch,
};
