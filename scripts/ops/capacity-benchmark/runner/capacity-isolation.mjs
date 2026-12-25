import { readFile } from 'node:fs/promises';
import process from 'node:process';

import {
  jsonAfterPrefix,
  k6ProcessTimeoutMs,
  metricValue,
} from '../support/capacity-benchmark-utils.mjs';
import {
  assertControlAccepted,
  isIsolationArm,
  isolationArms,
  isolationPhases,
  isolationStagePlan,
  judgeVictim,
  organizationActivity,
  pressureCandidate,
  refusalCodes,
  victimRoutes,
} from '../support/capacity-isolation-utils.mjs';
import { lastLines, runProcess } from './capacity-benchmark-process.mjs';

/** @typedef {import('../support/capacity-isolation-utils.mjs').IsolationArm} IsolationArm */
/** @typedef {import('../support/capacity-isolation-utils.mjs').IsolationTolerance} IsolationTolerance */
/** @typedef {import('../support/capacity-isolation-utils.mjs').RouteOutcomes} RouteOutcomes */
/** @typedef {import('./capacity-benchmark-process.mjs').RunProcessOptions} RunProcessOptions */
/** @typedef {Record<string, {values?: Record<string, unknown>}>} MetricSet */
/** @typedef {{samples: Array<{at: string, cpuPercent: number, memoryBytes: number | null}>, stop: () => void}} ResourceWatcher */
/** @typedef {{p50: number | null, p95: number | null, max: number | null}} Distribution */
/** @typedef {{sampleCount: number, windowSeconds: number, cpuSeconds: number} & Record<'eventLoopMs' | 'eventLoopUtilization' | 'heapRatio' | 'rssBytes' | 'heapUsedBytes' | 'externalBytes', Distribution>} RuntimeSummary */
/** @typedef {{warmup: number, contention: number, recovery: number}} PhaseSeconds */
/**
 * @typedef {{
 *   appContainerId: string,
 *   appCpus: number,
 *   dockerCompose: (args: string[], options?: RunProcessOptions) => Promise<{stdout: string, stderr: string}>,
 *   environment: NodeJS.ProcessEnv,
 *   waitForHealthyApp: () => Promise<string>,
 *   restartCount: () => Promise<number>,
 *   watchResources: () => ResourceWatcher,
 *   stubLatencyMs: number,
 *   stubLongLatencyMs: number,
 *   redisRttMs: number,
 *   onStage: (stage: unknown) => void,
 * }} IsolationStack
 */

const toleranceFile = new URL('../isolation-tolerance.json', import.meta.url);

/** The statements the isolation evidence names, as pg_stat_statements LIKE patterns. */
const statements = {
  ownershipRead: '%FROM speaking_v2_result_ownership%ANY(%',
  usageWrite: 'INSERT INTO%usage_records%',
};

/** @param {string} name @param {number} fallback */
function setting(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/** @returns {IsolationArm[]} */
function selectedArms() {
  const names = process.env.BENCHMARK_ISOLATION_ARMS;
  const arms =
    names === undefined || names === ''
      ? // These arms answer another question, so they run only by name.
        Object.entries(isolationArms).flatMap(
          ([arm, { squeeze, identifiers }]) =>
            squeeze === undefined && identifiers === undefined ? [arm] : [],
        )
      : names.split(',');
  return arms.map((arm) => {
    if (!isIsolationArm(arm)) throw new Error(`unknown isolation arm ${arm}`);
    return arm;
  });
}

/** @returns {Promise<IsolationTolerance | undefined>} */
async function recordedTolerance() {
  try {
    return /** @type {IsolationTolerance} */ (
      JSON.parse(await readFile(toleranceFile, 'utf8'))
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Runs every selected arm between repeated victim-only controls. Each stage
 * starts from a fresh process and an empty Redis, so an adaptive limit or a
 * rate window left by one arm cannot reach the next.
 *
 * @param {IsolationStack} stack
 */
export async function runIsolationProfile(stack) {
  const arms = selectedArms();
  const controlCount = setting('BENCHMARK_ISOLATION_CONTROLS', 3);
  const minimumSamples = setting('BENCHMARK_ISOLATION_MINIMUM_SAMPLES', 100);
  const victimRateRps = setting('BENCHMARK_ISOLATION_VICTIM_RATE_RPS', 3);
  /** @type {PhaseSeconds} */
  const phases = {
    warmup: setting('BENCHMARK_ISOLATION_WARMUP_SECONDS', 20),
    contention: setting('BENCHMARK_ISOLATION_CONTENTION_SECONDS', 120),
    recovery: setting('BENCHMARK_ISOLATION_RECOVERY_SECONDS', 30),
  };
  // The victim workload a tolerance was calibrated on; another one needs its
  // own calibration.
  const workload = [
    `victim=${victimRateRps}rps:${victimRoutes.join('+')}`,
    `phases=${phases.warmup}/${phases.contention}/${phases.recovery}s`,
    `stub=${stack.stubLatencyMs}ms`,
    `redis=${stack.redisRttMs}ms`,
  ].join(' ');
  const recorded = await recordedTolerance();
  const tolerance = recorded?.workload === workload ? recorded : undefined;

  await psql(stack, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
  const actorByApiKeyId = await isolationActors(stack);
  const plan = isolationStagePlan(arms, controlCount);
  /** @type {Array<Awaited<ReturnType<typeof runStage>>>} */
  const stages = [];
  for (const [index, arm] of plan.entries()) {
    process.stdout.write(
      `Running isolation stage ${index + 1}/${plan.length}: ${arm}...\n`,
    );
    const stage = await runStage(stack, {
      arm,
      phases,
      victimRateRps,
      actorByApiKeyId,
    });
    stages.push(stage);
    stack.onStage(stage);
    if (index === 0) {
      assertControlAccepted(
        stage.phases.contention.victim,
        stage.refusals.contention.victim,
      );
    }
  }

  const controls = stages.filter(({ arm }) => arm === 'control');
  const judged = stages.map((stage) => ({
    ...stage,
    // A control is judged against the other controls, never against itself.
    victimVerdicts: judgeVictim(
      stage.phases.contention.victim,
      controls
        .filter((control) => control !== stage)
        .map((control) => control.phases.contention.victim),
      tolerance,
      minimumSamples,
    ),
  }));
  /** @param {(runtime: RuntimeSummary) => Distribution} read */
  const candidate = (read) =>
    pressureCandidate(
      judged
        .filter(
          ({ victimVerdicts, counters }) =>
            // Load shedding breaks the victim whatever the process pressure is.
            counters.aihub_shed_requests_total === 0 &&
            victimVerdicts.every(
              ({ verdict }) => verdict === 'isolated' || verdict === 'breached',
            ),
        )
        .map((stage) => ({
          p95: read(stage.runtime).p95,
          max: read(stage.runtime).max,
          breached: stage.victimVerdicts.some(
            ({ verdict }) => verdict === 'breached',
          ),
        })),
    );
  return {
    configuration: {
      workload,
      arms: Object.fromEntries(arms.map((arm) => [arm, isolationArms[arm]])),
      controlCount,
      minimumSamples,
      phases,
      stubLatencyMs: stack.stubLatencyMs,
      stubLongLatencyMs: stack.stubLongLatencyMs,
      redisRttMs: stack.redisRttMs,
      aggregationIdentifiers: await aggregationIdentifiers(stack),
      maxConcurrentPerOrganization: 20,
      offenderApiKeys: 3,
      jwksPublicKeys: 16,
    },
    tolerance: tolerance ?? null,
    stages: judged,
    pressureCandidates: {
      eventLoopMs: candidate((runtime) => runtime.eventLoopMs),
      heapRatio: candidate((runtime) => runtime.heapRatio),
    },
  };
}

/**
 * @param {IsolationStack} stack
 * @param {{arm: IsolationArm, phases: PhaseSeconds, victimRateRps: number, actorByApiKeyId: Record<string, string>}} options
 */
async function runStage(
  stack,
  { arm, phases, victimRateRps, actorByApiKeyId },
) {
  await stack.dockerCompose(['exec', '-T', 'redis', 'redis-cli', 'FLUSHALL']);
  await stack.dockerCompose(['restart', 'aihub'], { timeout: 60_000 });
  await stack.waitForHealthyApp();
  await psql(stack, 'SELECT pg_stat_statements_reset();');
  const restartsBefore = await stack.restartCount();
  const watcher = stack.watchResources();
  const since = new Date().toISOString();
  const { squeeze } = isolationArms[arm];
  try {
    await controlRuntimeProbe(
      stack,
      `/start?heapRatio=${squeeze?.heapRatio ?? 0}`,
    );
    if (squeeze?.cpus !== undefined) await limitCpus(stack, squeeze.cpus);
    const totalSeconds = phases.warmup + phases.contention + phases.recovery;
    const result = await stack.dockerCompose(
      [
        'run',
        '--rm',
        '--no-deps',
        '-e',
        `ISOLATION_ARM=${arm}`,
        '-e',
        `ISOLATION_VICTIM_RATE_RPS=${victimRateRps}`,
        '-e',
        `ISOLATION_WARMUP_SECONDS=${phases.warmup}`,
        '-e',
        `ISOLATION_CONTENTION_SECONDS=${phases.contention}`,
        '-e',
        `ISOLATION_RECOVERY_SECONDS=${phases.recovery}`,
        'k6',
        'run',
        '--quiet',
        '/harness/k6/capacity-isolation-k6.js',
      ],
      {
        timeout: k6ProcessTimeoutMs(totalSeconds),
        killProcessGroup: true,
        killSignal: 'SIGKILL',
      },
    );
    if (squeeze?.cpus !== undefined) await limitCpus(stack, stack.appCpus);
    const runtime = /** @type {RuntimeSummary} */ (
      await controlRuntimeProbe(stack, '/stop')
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const summary = /** @type {{metrics: MetricSet} | undefined} */ (
      jsonAfterPrefix(output, 'BENCHMARK_SUMMARY_JSON ')
    );
    const started = /** @type {{atMs: number} | undefined} */ (
      jsonAfterPrefix(output, 'ISOLATION_STARTED ')
    );
    const counters = /** @type {Record<string, number> | undefined} */ (
      jsonAfterPrefix(output, 'ISOLATION_COUNTERS ')
    );
    if (
      summary === undefined ||
      started === undefined ||
      counters === undefined
    ) {
      throw new Error(
        `isolation arm ${arm}: k6 did not report its results\n${lastLines(output, 20)}`,
      );
    }
    const contentionFromMs = started.atMs + phases.warmup * 1000;
    const contentionToMs = contentionFromMs + phases.contention * 1000;
    const logs = await runProcess(
      'docker',
      ['logs', `--since=${since}`, stack.appContainerId],
      { timeout: 60_000, env: stack.environment },
    );
    const samples = watcher.samples.filter(({ at }) => {
      const atMs = Date.parse(at);
      return atMs >= contentionFromMs && atMs < contentionToMs;
    });
    return {
      arm,
      startedAt: new Date(started.atMs).toISOString(),
      phases: phaseOutcomes(summary.metrics, arm, phases),
      refusals: refusalOutcomes(summary.metrics),
      droppedIterations:
        metricValue(summary.metrics, 'dropped_iterations', 'count') ?? 0,
      organizations: organizationActivity(
        logs.stdout,
        actorByApiKeyId,
        contentionFromMs,
        contentionToMs,
      ),
      gauges: gaugeOutcomes(summary.metrics),
      counters,
      runtime,
      database: await statementTimings(stack),
      container: {
        cpuPercentPeak: Math.max(0, ...samples.map((item) => item.cpuPercent)),
        memoryBytesPeak: Math.max(
          0,
          ...samples.map((item) => item.memoryBytes ?? 0),
        ),
      },
      restarts: (await stack.restartCount()) - restartsBefore,
    };
  } finally {
    watcher.stop();
  }
}

/** @param {MetricSet} metrics @param {IsolationArm} arm @param {PhaseSeconds} phases */
function phaseOutcomes(metrics, arm, phases) {
  /** @param {string} actor @param {string[]} routes @param {'warmup' | 'contention' | 'recovery'} phase @returns {RouteOutcomes} */
  const outcomes = (actor, routes, phase) =>
    Object.fromEntries(
      routes.map((route) => {
        const tags = `{actor:${actor},route:${route},phase:${phase}}`;
        /** @param {string} name @param {string} statistic */
        const read = (name, statistic) =>
          metricValue(metrics, `isolation_${name}${tags}`, statistic);
        const accepted = read('accepted', 'count') ?? 0;
        /** @param {string} statistic */
        // k6 reports 0 for a declared series that never took a sample.
        const latency = (statistic) =>
          accepted === 0 ? null : read('latency', statistic);
        return [
          route,
          {
            requests: read('requests', 'count') ?? 0,
            accepted,
            p50Ms: latency('med'),
            p95Ms: latency('p(95)'),
            p99Ms: latency('p(99)'),
            goodputRps: (read('goodput', 'count') ?? 0) / phases[phase],
          },
        ];
      }),
    );
  /** @param {'warmup' | 'contention' | 'recovery'} phase */
  const both = (phase) => ({
    victim: outcomes('victim', victimRoutes, phase),
    offender: outcomes('offender', isolationArms[arm].offenderRoutes, phase),
  });
  return {
    warmup: both('warmup'),
    contention: both('contention'),
    recovery: both('recovery'),
  };
}

/**
 * Refusals as each caller saw them. A request shed before authentication is
 * logged without its API key, so only the caller can attribute it.
 *
 * @param {MetricSet} metrics
 */
function refusalOutcomes(metrics) {
  /** @param {string} actor @param {string} phase @returns {Record<string, number>} */
  const seen = (actor, phase) =>
    Object.fromEntries(
      refusalCodes.flatMap((code) => {
        const series = `isolation_refusals{actor:${actor},code:${code},phase:${phase}}`;
        const count = metricValue(metrics, series, 'count') ?? 0;
        return count > 0 ? [[code, count]] : [];
      }),
    );
  /** @param {string} phase */
  const both = (phase) => ({
    victim: seen('victim', phase),
    offender: seen('offender', phase),
  });
  return {
    warmup: both('warmup'),
    contention: both('contention'),
    recovery: both('recovery'),
  };
}

/** @param {MetricSet} metrics */
function gaugeOutcomes(metrics) {
  /** @type {Record<string, Record<string, {p95: number | null, max: number | null} | null>>} */
  const result = {};
  for (const name of [
    'postgresPoolWaiting',
    'downstreamPoolQueued',
    'fairQueueDepth',
    'shedLevel',
    'asyncOldestQueuedSeconds',
  ]) {
    result[name] = Object.fromEntries(
      isolationPhases.map((phase) => {
        const series = `isolation_gauge{gauge:${name},phase:${phase}}`;
        const sampled = (metricValue(metrics, series, 'count') ?? 0) > 0;
        return [
          phase,
          sampled
            ? {
                p95: metricValue(metrics, series, 'p(95)'),
                max: metricValue(metrics, series),
              }
            : null,
        ];
      }),
    );
  }
  return result;
}

/** @param {IsolationStack} stack @param {number} cpus */
async function limitCpus(stack, cpus) {
  await runProcess(
    'docker',
    ['update', `--cpus=${cpus}`, stack.appContainerId],
    { env: stack.environment, timeout: 30_000 },
  );
}

/** @param {IsolationStack} stack @param {string} pathName @returns {Promise<unknown>} */
async function controlRuntimeProbe(stack, pathName) {
  const script = `fetch('http://127.0.0.1:39118${pathName}', { method: 'POST' }).then(async (response) => { if (!response.ok) throw new Error('runtime probe answered ' + response.status); process.stdout.write(await response.text()); }).catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });`;
  const result = await runProcess(
    'docker',
    ['exec', '-e', 'NODE_OPTIONS=', stack.appContainerId, 'node', '-e', script],
    { env: stack.environment, timeout: 30_000 },
  );
  return /** @type {unknown} */ (JSON.parse(result.stdout));
}

/** @param {IsolationStack} stack @param {string} sql */
async function psql(stack, sql) {
  const result = await stack.dockerCompose(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username=aihub_benchmark',
      '--dbname=aihub_benchmark',
      '--no-align',
      '--tuples-only',
      '--set=ON_ERROR_STOP=1',
      '--command',
      sql,
    ],
    { timeout: 30_000 },
  );
  return result.stdout.trim();
}

/** @param {IsolationStack} stack @returns {Promise<Record<string, string>>} */
async function isolationActors(stack) {
  const rows = await psql(
    stack,
    `SELECT json_object_agg(key.id, CASE organization.name
       WHEN 'Isolation victim' THEN 'victim' ELSE 'offender' END)
     FROM api_keys AS key
     JOIN organizations AS organization ON organization.id = key.organization_id
     WHERE organization.name LIKE 'Isolation %'`,
  );
  const actors = /** @type {Record<string, string> | null} */ (
    JSON.parse(rows)
  );
  if (actors === null)
    throw new Error('isolation Organizations were not seeded');
  return actors;
}

/** @param {IsolationStack} stack */
async function aggregationIdentifiers(stack) {
  return Number(
    await psql(
      stack,
      `SELECT count(*) FROM speaking_v2_result_ownership
       WHERE end_user_id = 'isolation-offender' AND kind = 'response'`,
    ),
  );
}

/** @param {IsolationStack} stack @returns {Promise<Record<string, {calls: number, meanMs: number, stddevMs: number, maxMs: number} | null>>} */
async function statementTimings(stack) {
  const entries = await Promise.all(
    Object.entries(statements).map(async ([name, pattern]) => {
      const row = await psql(
        stack,
        `SELECT json_build_object('calls', calls,
           'meanMs', round(mean_exec_time::numeric, 3),
           'stddevMs', round(stddev_exec_time::numeric, 3),
           'maxMs', round(max_exec_time::numeric, 3))
         FROM pg_stat_statements WHERE query LIKE '${pattern}'
         ORDER BY calls DESC LIMIT 1`,
      );
      return [
        name,
        row === '' ? null : /** @type {unknown} */ (JSON.parse(row)),
      ];
    }),
  );
  return /** @type {Record<string, {calls: number, meanMs: number, stddevMs: number, maxMs: number} | null>} */ (
    Object.fromEntries(entries)
  );
}
