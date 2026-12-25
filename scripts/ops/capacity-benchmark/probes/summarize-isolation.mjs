import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { calibrateTolerance } from '../support/capacity-isolation-utils.mjs';

/** @typedef {Awaited<ReturnType<typeof import('../runner/capacity-isolation.mjs').runIsolationProfile>>} IsolationProfile */
/** @typedef {IsolationProfile & {benchmark: {repetition: number, runtimeCommit: string, runnerDescription: string | null, host: {cpuModel: string | null, logicalCpuCount: number}}}} IsolationReport */

const expectedRepetitions = Number(process.argv[2] ?? 3);
const artifactRoot = path.resolve(
  process.argv[3] ?? 'artifacts/capacity-benchmark',
);

/** @type {IsolationReport[]} */
const reports = [];
for (const entry of await readdir(artifactRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const contents = await readFile(
    path.join(artifactRoot, entry.name, 'isolation-results.json'),
    'utf8',
  ).catch(() => undefined);
  if (contents !== undefined) {
    reports.push(/** @type {IsolationReport} */ (JSON.parse(contents)));
  }
}
reports.sort(
  (left, right) => left.benchmark.repetition - right.benchmark.repetition,
);
if (reports.length === 0)
  throw new Error('no isolation-results.json was found');
const [first] = reports;
if (
  reports.some(
    (report) =>
      report.benchmark.runtimeCommit !== first.benchmark.runtimeCommit ||
      report.configuration.workload !== first.configuration.workload,
  )
) {
  throw new Error('isolation repetitions differ in commit or workload');
}

const complete = reports.length === expectedRepetitions;
const calibration = complete
  ? calibrateTolerance(
      reports.map((report) =>
        report.stages
          .filter(({ arm }) => arm === 'control')
          .map((stage) => stage.phases.contention.victim),
      ),
      first.configuration.minimumSamples,
    )
  : undefined;
const summary = {
  runtimeCommit: first.benchmark.runtimeCommit,
  runnerDescription: first.benchmark.runnerDescription,
  repetitions: reports.length,
  expectedRepetitions,
  configuration: first.configuration,
  tolerance: first.tolerance,
  // Commit this as isolation-tolerance.json, with calibratedFrom naming the
  // run, before the validation run it will judge.
  proposedTolerance:
    calibration === undefined
      ? null
      : {
          calibratedFrom: '',
          workload: first.configuration.workload,
          ...calibration,
        },
  pressureCandidates: reports.map((report) => report.pressureCandidates),
  hosts: reports.map((report) => report.benchmark.host.cpuModel),
};
const markdown = render();
await Promise.all([
  writeFile(
    path.join(artifactRoot, 'isolation-summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
  ),
  writeFile(path.join(artifactRoot, 'isolation-summary.md'), markdown),
]);
process.stdout.write(markdown);

/** @param {number | null | undefined} value @param {number} [digits] */
function number(value, digits = 0) {
  return typeof value === 'number' ? value.toFixed(digits) : '-';
}

function render() {
  const lines = [
    '# Capacity isolation',
    '',
    `- Commit: \`${summary.runtimeCommit}\``,
    `- Runner: ${summary.runnerDescription ?? 'not recorded'}; ${summary.hosts.join(', ')}`,
    `- Repetitions: ${summary.repetitions} of ${expectedRepetitions}`,
    `- Workload: ${summary.configuration.workload}`,
    `- Tolerance applied: ${summary.tolerance === null ? 'none recorded for this workload' : `p95 ratio ${summary.tolerance.p95Ratio}, accepted share ${summary.tolerance.minimumAcceptedShare} (${summary.tolerance.calibratedFrom})`}`,
    `- Tolerance these controls support: ${calibration === undefined ? 'none (a repetition or its samples are missing)' : `p95 ratio ${calibration.p95Ratio}, accepted share ${calibration.minimumAcceptedShare}`}`,
    '',
    '## Victim during contention',
    '',
    '| Rep | Arm | Route | Requests | Accepted share | p95 / p99 (ms) | Control p95 (ms) | Ratio | Recovery p95 (ms) | Verdict |',
    '| ---: | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- |',
  ];
  for (const { benchmark, stages } of reports) {
    for (const stage of stages) {
      for (const verdict of stage.victimVerdicts) {
        const outcome = stage.phases.contention.victim[verdict.route];
        lines.push(
          `| ${benchmark.repetition} | ${stage.arm} | ${verdict.route} | ${outcome.requests} | ${number(verdict.acceptedShare, 3)} | ${number(outcome.p95Ms)} / ${number(outcome.p99Ms)} | ${number(verdict.controlP95Ms)} | ${number(verdict.p95Ratio, 3)} | ${number(stage.phases.recovery.victim[verdict.route].p95Ms)} | ${verdict.verdict} |`,
        );
      }
    }
  }
  lines.push(
    '',
    '## Organizations and shared resources during each stage',
    '',
    '| Rep | Arm | Offender accepted / responses | Offender refusals | Victim refusals | Shed level max / requests shed | Held mean / peak: offender, victim | Fair queue max | Pool waiting max | Ownership read mean / max (ms) | Event loop p95 / max (ms) | Heap ratio p95 / max | RSS / external max (MiB) | CPU (s) | Async queue age max (s) |',
    '| ---: | --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- | --- | ---: | ---: |',
  );
  /** @param {Record<string, number>} codes */
  const refusals = (codes) =>
    Object.entries(codes)
      .map(([code, count]) => `${code}: ${count}`)
      .join('; ') || 'none';
  /** @param {{mean: number, peak: number}} held */
  const heldText = (held) => `${number(held.mean, 1)} / ${held.peak}`;
  /** @param {number | null} bytes */
  const mebibytes = (bytes) =>
    number(bytes === null ? null : bytes / 1024 ** 2);
  for (const { benchmark, stages } of reports) {
    for (const stage of stages) {
      const { offender, victim } = stage.organizations;
      const read = stage.database.ownershipRead;
      lines.push(
        `| ${benchmark.repetition} | ${stage.arm} | ${offender.accepted} / ${offender.responses} | ${refusals(stage.refusals.contention.offender)} | ${refusals(stage.refusals.contention.victim)} | ${number(stage.gauges.shedLevel.contention?.max)} / ${stage.counters.aihub_shed_requests_total} | ${heldText(offender.heldConcurrency)}, ${heldText(victim.heldConcurrency)} | ${number(stage.gauges.fairQueueDepth.contention?.max)} | ${number(stage.gauges.postgresPoolWaiting.contention?.max)} | ${number(read?.meanMs, 1)} / ${number(read?.maxMs, 1)} | ${number(stage.runtime.eventLoopMs.p95, 1)} / ${number(stage.runtime.eventLoopMs.max, 1)} | ${number(stage.runtime.heapRatio.p95, 3)} / ${number(stage.runtime.heapRatio.max, 3)} | ${mebibytes(stage.runtime.rssBytes.max)} / ${mebibytes(stage.runtime.externalBytes.max)} | ${number(stage.runtime.cpuSeconds, 1)} | ${number(stage.gauges.asyncOldestQueuedSeconds.contention?.max)} |`,
      );
    }
  }
  lines.push(
    '',
    '## Process pressure',
    '',
    'Highest sample of the stages that kept the victim whole, against the lowest p95 of the stages that broke it without load shedding.',
    '',
    '| Rep | Signal | Highest isolated | Lowest breached | Separates |',
    '| ---: | --- | ---: | ---: | --- |',
  );
  for (const { benchmark, pressureCandidates } of reports) {
    for (const [signal, found] of Object.entries(pressureCandidates)) {
      lines.push(
        `| ${benchmark.repetition} | ${signal} | ${number(found.highestIsolated, 3)} | ${number(found.lowestBreached, 3)} | ${found.separates ? 'yes' : 'no'} |`,
      );
    }
  }
  lines.push(
    '',
    'Login traffic carries no API key, so the login_storm offender appears only in the raw report. Verdicts are relative to this runner and are not host capacity.',
    '',
  );
  return lines.join('\n');
}
