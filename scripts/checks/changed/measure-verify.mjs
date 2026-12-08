#!/usr/bin/env node
/**
 * Measures wall time and peak memory of local verification (#2218).
 *
 * Runs each `verify` chain step individually, one whole `bun run verify`,
 * and `bun run check:changed` against a one-file production diff and a
 * spec-only diff (3 warm samples each, created and reverted in place).
 * Peak memory is the summed Working Set of the measured process tree,
 * sampled every 500 ms via Win32_Process (Windows baseline tool).
 * Results stream to the --out JSON file after every measurement.
 *
 * Usage: node scripts/ops/measure-verify.mjs [--out <path>]
 */
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const outIndex = process.argv.indexOf('--out');
const outPath =
  outIndex === -1
    ? path.join(tmpdir(), 'aihub-measure-verify.json')
    : (process.argv[outIndex + 1] ??
      path.join(tmpdir(), 'aihub-measure-verify.json'));

/**
 * @typedef {{label: string, exitCode: number | null, elapsedMs: number, peakRssMiB: number}} Measurement
 * @typedef {{median: number, min: number, max: number}} Summary
 * @typedef {{ProcessId: number, ParentProcessId: number, WorkingSetSize: number}} ProcessRow
 */

const VERIFY_STEPS = [
  ['generate:prisma-client', '--runtime'],
  ['knip:verify'],
  ['lint:verify'],
  ['check:batch', '--verify'],
  ['type-check:verify'],
  ['test:verify'],
  ['check:duplication'],
  ['test:duplication'],
  ['test:duplication-register'],
  ['test:monitoring-config'],
  ['build:verify'],
  ['check:build-output'],
  ['type-check:scripts'],
  ['check:imports:dist'],
];

/**
 * Linux fallback: summed VmRSS of the tree from /proc.
 * @param {number} rootPid
 * @returns {Promise<number>}
 */
async function treeRssBytesLinux(rootPid) {
  /** @type {Map<number, number[]>} */
  const children = new Map();
  /** @type {Map<number, number>} */
  const rssByPid = new Map();
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      const fields = stat.slice(closeParen + 2).split(' ');
      const ppid = Number(fields[1]);
      const status = await readFile(`/proc/${entry}/status`, 'utf8');
      const rssLine = status
        .split('\n')
        .find((line) => line.startsWith('VmRSS:'));
      const rssKiB =
        rssLine === undefined ? 0 : Number(rssLine.split(/\s+/)[1] ?? 0);
      const pid = Number(entry);
      rssByPid.set(pid, rssKiB * 1024);
      const bucket = children.get(ppid) ?? [];
      bucket.push(pid);
      children.set(ppid, bucket);
    } catch {
      // Process exited between listing and reading; skip it.
    }
  }
  let total = 0;
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    total += rssByPid.get(pid) ?? 0;
    for (const childPid of children.get(pid) ?? []) stack.push(childPid);
  }
  return total;
}

/** @param {number} rootPid @returns {Promise<number>} summed Working Set bytes of the tree */
async function treeRssBytes(rootPid) {
  if (process.platform !== 'win32') return treeRssBytesLinux(rootPid);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const parsed = /** @type {unknown} */ (JSON.parse(stdout));
  const list = /** @type {ProcessRow[]} */ (
    Array.isArray(parsed) ? parsed : [parsed]
  );
  /** @type {Map<number, ProcessRow[]>} */
  const children = new Map();
  for (const row of list) {
    const bucket = children.get(row.ParentProcessId) ?? [];
    bucket.push(row);
    children.set(row.ParentProcessId, bucket);
  }
  let total = 0;
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    for (const row of list) {
      if (row.ProcessId === pid) total += Number(row.WorkingSetSize ?? 0);
    }
    for (const child of children.get(pid) ?? []) stack.push(child.ProcessId);
  }
  return total;
}

/**
 * @param {string} label
 * @param {readonly string[]} args bun arguments
 * @returns {Promise<{label: string, exitCode: number | null, elapsedMs: number, peakRssMiB: number}>}
 */
async function measure(label, args) {
  const startedAt = performance.now();
  let peak = 0;
  let polling = true;
  const child = spawn('bun', args, { cwd: root, stdio: 'inherit' });
  const pid = child.pid;
  const poll = async () => {
    while (polling && pid !== undefined) {
      try {
        peak = Math.max(peak, await treeRssBytes(pid));
      } catch {
        // A missed sample only narrows the peak; keep measuring time.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const pollingDone = poll();
  const exitCode = await /** @type {Promise<number | null>} */ (
    new Promise((resolve) => {
      child.once('error', () => resolve(1));
      child.once('close', (code) => resolve(code));
    })
  );
  polling = false;
  await pollingDone;
  const result = {
    label,
    exitCode,
    elapsedMs: Math.round(performance.now() - startedAt),
    peakRssMiB: Math.round((peak / (1024 * 1024)) * 10) / 10,
  };
  console.log(
    `${label}: exit=${result.exitCode} ${result.elapsedMs}ms peak=${result.peakRssMiB}MiB`,
  );
  return result;
}

/** @param {number[]} values @returns {{median: number, min: number, max: number}} */
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return {
    median: Math.round(median),
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

/** @param {...string} args @returns {Promise<string>} */
async function git(...args) {
  const { stdout } = await execFileAsync('git', args, { cwd: root });
  return stdout.trim();
}

/**
 * Appends a comment-only line, stages it, runs fn, reverts.
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withCommentDiff(file, fn) {
  appendFileSync(path.join(root, file), '\n// measure-verify probe\n');
  await git('add', file);
  try {
    return await fn();
  } finally {
    await git('reset', '--quiet', '--', file);
    await git('checkout', '--', file);
  }
}

async function main() {
  const bunVersion = (
    await execFileAsync('bun', ['--version'], { cwd: root })
  ).stdout.trim();
  const results = {
    environment: {
      commit: await git('rev-parse', 'HEAD'),
      cleanTree: (await git('status', '--porcelain')) === '',
      platform: `${process.platform} ${process.platform === 'win32' ? 'Windows' : ''}`,
      cpus: cpus()[0]?.model ?? 'unknown',
      cpuCount: cpus().length,
      totalRamGiB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
      freeRamGiBAtStart: Math.round((freemem() / 2 ** 30) * 10) / 10,
      nodeVersion: process.version,
      bunVersion,
      distPresent: existsSync(path.join(root, 'dist', 'main.js')),
      startedAt: new Date().toISOString(),
      finishedAt: '',
    },
    steps: /** @type {Measurement[]} */ ([]),
    wholeVerify: /** @type {Measurement[]} */ ([]),
    changed:
      /** @type {Record<string, {samples: Measurement[], elapsed: Summary, exitCodes: (number | null)[]}>} */ ({}),
  };

  const save = () => {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`);
  };
  save();

  for (const [script, ...extra] of VERIFY_STEPS) {
    results.steps.push(await measure(script, ['run', script, ...extra]));
    save();
  }

  results.wholeVerify.push(await measure('bun run verify', ['run', 'verify']));
  save();

  const workloads = [
    ['changed:production', 'src/common/is-record.ts'],
    ['changed:spec', 'src/common/is-record.spec.ts'],
  ];
  for (const [label, file] of workloads) {
    const samples = await withCommentDiff(file, async () => {
      /** @type {Measurement[]} */
      const collected = [];
      for (let i = 0; i < 3; i += 1) {
        collected.push(
          await measure(`${label} #${i + 1}`, ['run', 'check:changed']),
        );
        save();
      }
      return collected;
    });
    results.changed[label] = {
      samples,
      elapsed: summarize(samples.map((s) => s.elapsedMs)),
      exitCodes: samples.map((s) => s.exitCode),
    };
    save();
  }

  results.environment.finishedAt = new Date().toISOString();
  save();
  console.log(`results written to ${outPath}`);
}

await main();
