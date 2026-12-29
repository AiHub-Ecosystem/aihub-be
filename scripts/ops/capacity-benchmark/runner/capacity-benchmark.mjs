import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  adaptiveConcurrencyChecks,
  appMetricsAreQuiet,
  appendStreamingMarkerChunk,
  calibrationArm,
  contentionJobsFitLoadWindow,
  goodputCountsBySecond,
  gradedPathSampleAdequacy,
  gradingRouteDeadlinesMs,
  hasCompleteLoadDelivery,
  hasMinimumRouteSamples,
  highestPassingRate,
  isGradingRouteName,
  jsonAfterPrefix,
  k6ProcessTimeoutMs,
  metricValue,
  minimumGradingHoldSeconds,
  overloadRate,
  parseDockerImageIdentity,
  parseDockerStats,
  pressureCpuHistogramBucketBounds,
  readinessFailureCauses,
  summarizeGradedPathTimings,
  summarizeProcessPressureCpuHistogram,
  taggedMetricValues,
} from '../support/capacity-benchmark-utils.mjs';
import { lastLines, runProcess } from './capacity-benchmark-process.mjs';
import { runIsolationProfile } from './capacity-isolation.mjs';

/** @typedef {'writing_task1' | 'writing_task2' | 'speaking_multipart' | 'speaking_json'} GradingRouteName */
/** @typedef {'login' | 'refresh' | 'web_session_exchange'} AuthRouteName */
/** @typedef {GradingRouteName | AuthRouteName} BenchmarkRouteName */
/** @typedef {BenchmarkRouteName | 'mixed_grading' | 'auth_and_grading'} BenchmarkWorkload */
/** @typedef {{p50: number | null, p95: number | null, p99: number | null}} Percentiles */
/** @typedef {import('../support/capacity-benchmark-utils.mjs').PathPercentiles} PathPercentiles */
/** @typedef {import('../support/capacity-benchmark-utils.mjs').PathTimings} PathTimings */
/** @typedef {{count: number, requestsPerSecond: number, deadlineMs: number}} RouteGoodput */
/** @typedef {{count: number, failures: number, missedSamples: number, latencyMs: Percentiles, failuresByCause?: Record<string, number>}} ProbeResult */
/** @typedef {{count: number, p50Ms: number | null, p95Ms: number | null, p99Ms: number | null, errorCount: number, acceptedLatencyMs: Percentiles, goodput?: RouteGoodput, goodputBySecond?: number[], timingsByPath?: Record<string, PathTimings>}} BenchmarkRoute */
/** @typedef {{organizationId: string, route: string, count: number, errorCount: number, p99Ms: number | null}} BenchmarkOrganizationLatency */
/** @typedef {{workload: string, label: string, offeredRateRps: number, holdDuration: string, completedRequests: number, completedRateRps?: number, droppedIterations?: number, routes: Record<string, BenchmarkRoute>, organizations?: BenchmarkOrganizationLatency[], probes: {health: ProbeResult, readiness: ProbeResult}, processPressureEventLoopCpu?: ReturnType<typeof summarizeProcessPressureCpuHistogram>, isOverload: boolean, isRecovery: boolean, sampleAdequacy?: {minimumSamples?: number, status?: string, routes?: Record<string, {count?: number, status: string}>, paths?: Record<string, Record<string, {count?: number, status: string}>>}}} BenchmarkRun */
/** @typedef {Record<string, {values?: Record<string, unknown>}>} MetricSet */
/** @typedef {{totalMs: number[], admissionMs: number[], completionMs: number[], paths: Record<string, {admissionMs: number[], completionMs: number[]}>, errorsByCode: Record<string, number>}} RequestTiming */
/** @typedef {BenchmarkRoute & {path: string, errorsByCode: Record<string, number>, transportErrorCount: number, correctedTotalMs: PathPercentiles, admissionMs: PathPercentiles, completionMs: PathPercentiles, timingsByPath: Record<string, PathTimings>, downstreamMs: Percentiles, gatewayTotalMs: Percentiles, responseShare?: number | null}} RouteResult */
/** @typedef {{NCPU: number, MemTotal: number, ServerVersion: string}} DockerInfo */
/** @typedef {{dnsLookupSampleCount: number, dnsLookupP95Ms: number | null, jwtVerifySampleCount: number, jwtVerifyP95Ms: number | null, probeFailures: number, processRssPeakBytes: number}} ProbeSamples */
/** @typedef {{waits: number, refusals: number}} Argon2QueueMetrics */
/** @typedef {ProbeSamples & {queueMetrics: Argon2QueueMetrics}} Argon2BurstResponse */
/** @typedef {{accepted: boolean, queueWaitCount: number, startedAt: string}} Argon2ChartResponse */
/** @typedef {{startedAt: string, completedAt: string, result: string} | null} Argon2ChartVerification */
/** @typedef {{idle: ProbeSamples, burst: ProbeSamples, chartVerification: Argon2ChartVerification, queueMetrics: Argon2QueueMetrics}} Argon2StopResponse */
/** @typedef {{cpuPercent: number | null, memoryBytes: number | null, usedMemoryBytes: number | null}} ResourcePeak */
/** @typedef {{at: string, cpuPercent: number | null, memoryBytes?: number | null, usedMemoryBytes: number, freeMemoryBytes: number}} HostSample */
/** @typedef {{exitCode: number | null, stdout: string, stderr: string, durationMs: number}} AppCommandResult */
/** @typedef {{metrics: MetricSet}} K6Summary */
/** @typedef {{errors: number | Record<string, number>, redisRoundTripDelayMs: number}} StubStats */

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), '../../../..');
const composeFile = path.join(
  repositoryRoot,
  'scripts/ops/capacity-benchmark/capacity-benchmark.compose.yml',
);
const stageRates = positiveIntegerList(
  process.env.BENCHMARK_STAGE_RATES_RPS ?? '4,8,16,32',
);
const duration = process.env.BENCHMARK_DURATION ?? '15s';
const minimumGradingSamples = positiveInteger(
  process.env.BENCHMARK_MINIMUM_GRADING_SAMPLES ?? '1000',
);
const repetition = positiveInteger(process.env.BENCHMARK_REPETITION ?? '1');
const profile = process.env.BENCHMARK_PROFILE ?? 'baseline';
const calibration =
  profile === 'calibration' ? calibrationArm(repetition) : null;
const runnerDescription = process.env.BENCHMARK_RUNNER_DESCRIPTION ?? null;
const redisRttMs = positiveInteger(process.env.BENCHMARK_REDIS_RTT_MS ?? '60');
const stubLatencyMs =
  calibration?.stubLatencyMs ??
  positiveInteger(process.env.BENCHMARK_STUB_LATENCY_MS ?? '2000');
const stubErrorRate = Number(process.env.BENCHMARK_STUB_ERROR_RATE ?? '0');
const maxVUs = positiveInteger(process.env.BENCHMARK_MAX_VUS ?? '256');
const cpuProfileEnabled = process.env.BENCHMARK_CPU_PROFILE_ENABLED === 'true';
const stubLongLatencyMs = positiveInteger(
  process.env.BENCHMARK_STUB_LONG_LATENCY_MS ?? '8000',
);
const argon2MaxConcurrency = positiveInteger(
  process.env.BENCHMARK_ARGON2_MAX_CONCURRENCY ?? '2',
);
const argon2ThreadpoolSize = positiveInteger(
  process.env.BENCHMARK_ARGON2_THREADPOOL_SIZE ?? '4',
);
const argon2BurstRateRps = positiveInteger(
  process.env.BENCHMARK_ARGON2_BURST_RATE_RPS ?? '16',
);
const metricsScenarioVUs = 1;
const maxLoadVUs = 2000;
const seededUserCount = maxVUs + metricsScenarioVUs;
const jobContentionDurationMs = 30_000;
const jobContentionMarginMs = 3000;
const appCpuLimit = calibration?.appCpuLimit ?? 1.5;
const appMemoryLimitBytes = 768 * 1024 * 1024;
/** @type {GradingRouteName[]} */
const gradingRouteNames = [
  'writing_task1',
  'writing_task2',
  'speaking_multipart',
  'speaking_json',
];
const runId = `${process.pid}-${Date.now()}`;
const projectName = `aihub-capacity-${runId}`;
const artifactDirectory = path.join(
  repositoryRoot,
  'artifacts/capacity-benchmark',
  runId,
);

if (process.argv.includes('--help')) {
  process.stdout.write(
    'Run the isolated capacity benchmark. BENCHMARK_PROFILE=isolation runs the offender/victim profile instead of the baseline; see docs/operations/capacity-benchmark.md for its settings. Configure BENCHMARK_STAGE_RATES_RPS, BENCHMARK_DURATION, BENCHMARK_MINIMUM_GRADING_SAMPLES, BENCHMARK_REPETITION, BENCHMARK_REDIS_RTT_MS, BENCHMARK_STUB_LATENCY_MS, BENCHMARK_STUB_ERROR_RATE, BENCHMARK_MAX_VUS, BENCHMARK_ARGON2_MAX_CONCURRENCY, BENCHMARK_ARGON2_THREADPOOL_SIZE, and BENCHMARK_ARGON2_BURST_RATE_RPS.\n',
  );
  process.exit(0);
}

if (
  stageRates.length < 2 ||
  stageRates.some((rate, index) => {
    const previousRate = stageRates[index - 1];
    return index > 0 && (previousRate === undefined || rate <= previousRate);
  }) ||
  !/^\d+s$/.test(duration) ||
  !['baseline', 'isolation', 'calibration'].includes(profile) ||
  redisRttMs % 2 !== 0 ||
  !Number.isFinite(stubErrorRate) ||
  stubErrorRate < 0 ||
  stubErrorRate > 1 ||
  argon2MaxConcurrency >= argon2ThreadpoolSize
) {
  throw new Error('invalid capacity benchmark settings');
}
if (maxVUs > maxLoadVUs) {
  throw new Error(
    `BENCHMARK_MAX_VUS cannot exceed the ${maxLoadVUs} supported load VUs`,
  );
}

const benchmarkRevision = gitRevision();
await mkdir(artifactDirectory, { recursive: true });
const harnessSnapshotDirectory = path.join(artifactDirectory, 'harness');
const harnessSnapshots = ['k6', 'probes', 'support'];
await Promise.all(
  harnessSnapshots.map(async (folder) =>
    cp(
      path.join(path.dirname(composeFile), folder),
      path.join(harnessSnapshotDirectory, folder),
      { recursive: true },
    ),
  ),
);
if (gitRevision() !== benchmarkRevision) {
  throw new Error(
    'Git checkout changed while benchmark harness was snapshotted',
  );
}
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const benchmarkEnvironment = {
  ...process.env,
  BENCHMARK_USER_COUNT: String(seededUserCount),
  BENCHMARK_VCS_REF: benchmarkRevision,
  BENCHMARK_HARNESS_PATH: path
    .relative(path.dirname(composeFile), harnessSnapshotDirectory)
    .split(path.sep)
    .join('/'),
  BENCHMARK_JWT_PRIVATE_KEY_B64: Buffer.from(
    appKey.export({ type: 'pkcs8', format: 'pem' }),
  ).toString('base64'),
  BENCHMARK_REDIS_ONE_WAY_DELAY_MS: String(redisRttMs / 2),
  BENCHMARK_PROFILE: profile,
  BENCHMARK_APP_CPUS: String(appCpuLimit),
  BENCHMARK_STUB_LATENCY_MS: String(stubLatencyMs),
  BENCHMARK_STUB_LONG_LATENCY_MS: String(stubLongLatencyMs),
  BENCHMARK_STUB_ERROR_RATE: String(stubErrorRate),
};
const composePrefix = [
  'compose',
  '--project-name',
  projectName,
  '--file',
  composeFile,
];
const startedAt = new Date();
/** @type {Array<BenchmarkRun & {processRssPeakBytes?: number | null, postgresPoolWaitingPeak?: Record<string, number>, appContainerResourcePeak?: ResourcePeak & {cpuPercentOfLimit: number | null, memoryPercentOfLimit: number | null}, hostResourcePeak?: ResourcePeak & {memoryPercentUsed: number | null}}>} */
const runs = [];
/** @type {ReturnType<typeof watchDockerStats> | undefined} */
let statsWatcher;
/** @type {ReturnType<typeof watchHostResources> | undefined} */
let hostWatcher;
/** @type {unknown[]} */
const isolationStages = [];
/** @type {Awaited<ReturnType<typeof runK6>> | undefined} */
let recovery;
/** @type {Awaited<ReturnType<typeof runJobContention>> | undefined} */
let contention;
let argon2Contention;
/** @type {string | undefined} */
let appContainerId;

try {
  process.stdout.write('Building the isolated benchmark images...\n');
  await dockerCompose(['build', 'aihub', 'seed']);
  if (gitRevision() !== benchmarkRevision) {
    throw new Error(
      'Git checkout changed while the benchmark images were built',
    );
  }
  process.stdout.write(
    'Starting disposable Postgres, Redis, and AI Service stub...\n',
  );
  await dockerCompose(['up', '-d', 'postgres', 'redis', 'benchmark-support']);
  await dockerCompose([
    'run',
    '--rm',
    '--no-deps',
    'aihub',
    'scripts/cli/migrate.mjs',
  ]);
  await dockerCompose(['run', '--rm', '--no-deps', 'seed']);
  await dockerCompose(['up', '-d', 'aihub']);
  appContainerId = await waitForHealthyApp();
  const dockerInfo = await readDockerInfo();
  statsWatcher = watchDockerStats(appContainerId);
  hostWatcher = watchHostResources();

  if (calibration)
    await runCalibration(appContainerId, dockerInfo, calibration);
  else if (profile === 'isolation')
    await runIsolation(appContainerId, dockerInfo);
  else await runBaseline(appContainerId, dockerInfo);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Capacity benchmark failed: ${message}\n`);
  process.exitCode = 1;
  // Keep the stages that did complete for diagnosis. The repetitions summary
  // reads only results.json, so a failed run never counts as a repetition.
  await writeFile(
    path.join(artifactDirectory, 'partial-results.json'),
    `${JSON.stringify(
      {
        benchmark: {
          startedAt: startedAt.toISOString(),
          failedAt: new Date().toISOString(),
          repetition,
          runtimeCommit: benchmarkRevision,
          error: message,
        },
        runs,
        isolationStages,
        sampledResources: {
          appContainer: statsWatcher?.samples ?? [],
          host: hostWatcher?.samples ?? [],
        },
      },
      null,
      2,
    )}\n`,
  ).catch(() => undefined);
} finally {
  statsWatcher?.stop();
  hostWatcher?.stop();
  if (cpuProfileEnabled && appContainerId !== undefined) {
    try {
      await dockerCompose(['stop', '--timeout', '30', 'aihub'], {
        timeout: 45_000,
      });
      const cpuProfileDirectory = path.join(artifactDirectory, 'cpu-profile');
      await mkdir(cpuProfileDirectory, { recursive: true });
      await runProcess(
        'docker',
        [
          'cp',
          `${appContainerId}:/tmp/aihub-cpu-profile/.`,
          cpuProfileDirectory,
        ],
        { env: benchmarkEnvironment, timeout: 30_000 },
      );
      const profiles = (await readdir(cpuProfileDirectory)).filter((file) =>
        file.endsWith('.cpuprofile'),
      );
      if (profiles.length === 0) {
        process.stderr.write(
          'CPU profile capture failed: Node CPU profile was not written by the AIHUB process.\n',
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(
          `Captured ${profiles.length} Node CPU profile(s).\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `CPU profile capture failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  }
  process.stdout.write('Cleaning up benchmark Compose project...\n');
  await dockerCompose(['down', '--volumes', '--remove-orphans'], {
    timeout: 60_000,
    killSignal: 'SIGKILL',
    killProcessGroup: true,
    stdio: 'ignore',
  }).catch((error) => {
    process.stderr.write(
      `Benchmark cleanup warning: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    // GitHub discards its hosted runner after the already-written report uploads.
    if (process.env.GITHUB_ACTIONS !== 'true') process.exitCode = 1;
  });
}

/** @param {string} appContainerId @param {DockerInfo} dockerInfo @param {ReturnType<typeof calibrationArm>} arm */
async function runCalibration(appContainerId, dockerInfo, arm) {
  if ((await dockerCpuLimit(appContainerId)) !== arm.appCpuLimit) {
    throw new Error('unexpected CPU limit for calibration');
  }
  const wave = arm.workload === 'writing_task1';
  const run = await runK6({
    appContainerId,
    workload: arm.workload,
    rate: arm.rate,
    runDuration: arm.runDuration,
    label: `Calibration: ${arm.workload} at ${arm.appCpuLimit} CPU`,
    routeNames: wave
      ? ['writing_task1']
      : [...gradingRouteNames, 'login', 'refresh', 'web_session_exchange'],
  });
  runs.push(run);
  const report = {
    benchmark: runProvenance(dockerInfo),
    stubLatencyMs,
    completeLoadDelivery: hasCompleteLoadDelivery(run),
    run,
  };
  await writeFile(
    path.join(artifactDirectory, 'calibration.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  const cpu = run.processPressureEventLoopCpu;
  if (
    run.restartsDuringRun !== 0 ||
    run.completedRequests === 0 ||
    typeof cpu?.count !== 'number' ||
    pressureCpuHistogramBucketBounds.some(
      (le) => cpu.buckets[le] === undefined,
    ) ||
    cpu.buckets['+Inf'] !== cpu.count
  ) {
    throw new Error('incomplete calibration load or CPU histogram');
  }
  if (!wave) return;
  const organizations = new Set(
    run.organizations
      ?.filter((row) => row.count > 0)
      .map((row) => row.organizationId),
  );
  if (
    organizations.size < 2 ||
    typeof run.fairQueueDepthPeak !== 'number' ||
    run.fairQueueDepthPeak <= 0 ||
    run.processRssPeakBytes === null ||
    typeof run.processHeapPeakBytes !== 'number'
  ) {
    throw new Error('missing multi-Organization queue or memory evidence');
  }
}

/** @param {string} appContainerId @param {DockerInfo} dockerInfo */
async function runIsolation(appContainerId, dockerInfo) {
  const report = {
    benchmark: { ...runProvenance(dockerInfo), completedAt: '' },
    ...(await runIsolationProfile({
      appContainerId,
      appCpus: await dockerCpuLimit(appContainerId),
      dockerCompose,
      environment: benchmarkEnvironment,
      waitForHealthyApp,
      restartCount: async () => dockerRestartCount(appContainerId),
      watchResources: () => watchDockerStats(appContainerId),
      stubLatencyMs,
      stubLongLatencyMs,
      redisRttMs,
      onStage: (stage) => isolationStages.push(stage),
    })),
    note: 'Relative isolation on this runner only. It is not host capacity (ADR-0255 section 11).',
  };
  report.benchmark.completedAt = new Date().toISOString();
  const resultPath = path.join(artifactDirectory, 'isolation-results.json');
  await writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`Isolation report written to ${resultPath}\n`);
}

/** @param {DockerInfo} dockerInfo */
function runProvenance(dockerInfo) {
  return {
    startedAt: startedAt.toISOString(),
    repetition,
    runtimeCommit: benchmarkRevision,
    runnerDescription,
    host: {
      operatingSystem: `${os.type()} ${os.release()}`,
      architecture: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? null,
      logicalCpuCount: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      dockerEngineCpuCount: dockerInfo.NCPU,
      dockerEngineMemoryBytes: dockerInfo.MemTotal,
      dockerEngineVersion: dockerInfo.ServerVersion,
    },
    target: {
      nodeEnvironment: 'test',
      cpuLimit: appCpuLimit,
      memoryLimitBytes: appMemoryLimitBytes,
    },
  };
}

/** @param {string} appContainerId @param {DockerInfo} dockerInfo */
async function runBaseline(appContainerId, dockerInfo) {
  const gradingRoutes = gradingRouteNames;
  /** @type {AuthRouteName[]} */
  const authRoutes = ['login', 'refresh', 'web_session_exchange'];
  /** @type {BenchmarkRouteName[]} */
  const routeNames = [...gradingRoutes, ...authRoutes];
  /** @type {Array<{ workload: BenchmarkWorkload; routeNames: BenchmarkRouteName[] }>} */
  const scenarios = [
    ...gradingRoutes.map((name) => ({ workload: name, routeNames: [name] })),
    { workload: 'mixed_grading', routeNames: gradingRoutes },
    ...authRoutes.map((name) => ({ workload: name, routeNames: [name] })),
    { workload: 'auth_and_grading', routeNames },
  ];

  for (const scenario of scenarios) {
    for (const rate of stageRates) {
      const label = `${scenario.workload} at ${rate} offered requests/s`;
      const runDuration = stageDuration(scenario.workload, rate);
      process.stdout.write(`Running ${label}...\n`);
      runs.push(
        await runK6({
          appContainerId,
          workload: scenario.workload,
          rate,
          routeNames: scenario.routeNames,
          runDuration,
          label,
        }),
      );
    }
  }

  await resetArgon2Probe(appContainerId);
  const idleArgon2Probe = await waitForIdleProbeSamples(appContainerId);
  /** @type {number | undefined} */
  let argon2BurstStartedAt;
  /** @type {number | undefined} */
  let argon2BurstFinishedAt;
  /** @type {Promise<Argon2ChartResponse> | undefined} */
  let chartProbeStart;
  /** @type {string | null} */
  let chartProbeError = null;
  const argon2Burst = await runK6({
    appContainerId,
    workload: 'login',
    rate: argon2BurstRateRps,
    routeNames: ['login'],
    runDuration: stageDuration('login', argon2BurstRateRps),
    label: `Argon2 login burst at ${argon2BurstRateRps} requests/s`,
    onLoadFinished: (finishedAt) => {
      argon2BurstFinishedAt = finishedAt;
    },
    onLoadStarted: (startedAt) => {
      argon2BurstStartedAt = startedAt;
      chartProbeStart = startArgon2ChartProbe(appContainerId).catch((error) => {
        chartProbeError =
          error instanceof Error ? error.message : String(error);
        return { accepted: false, queueWaitCount: 0, startedAt: '' };
      });
    },
  });
  if (chartProbeStart === undefined) {
    throw new Error('Argon2 contention run did not start its chart probe');
  }
  const chartProbeAccepted = await chartProbeStart;
  const argon2Probe = await stopArgon2Probe(appContainerId);
  const login = argon2Burst.routes.login;
  const argon2QueueWaitCount = Math.max(
    0,
    argon2Probe.queueMetrics.waits - idleArgon2Probe.queueMetrics.waits,
  );
  const argon2QueueRefusalCount = Math.max(
    0,
    argon2Probe.queueMetrics.refusals - idleArgon2Probe.queueMetrics.refusals,
  );
  const chartStartedAt = Date.parse(
    argon2Probe.chartVerification?.startedAt ?? '',
  );
  const chartCompletedAt = Date.parse(
    argon2Probe.chartVerification?.completedAt ?? '',
  );
  const chartVerificationOverlappedBurst =
    argon2BurstStartedAt !== undefined &&
    argon2BurstFinishedAt !== undefined &&
    chartStartedAt <= argon2BurstFinishedAt &&
    chartCompletedAt >= argon2BurstStartedAt;
  const argon2ProcessRssPeakBytes = Math.max(
    argon2Probe.burst.processRssPeakBytes,
    argon2Burst.processRssPeakBytes ?? 0,
  );
  const argon2RssGateBytes = 614 * 1024 * 1024;
  const argon2Checks = {
    loginSamplesRecorded: login.count > 0 && login.p95Ms !== null,
    idleProbesRecorded:
      idleArgon2Probe.dnsLookupSampleCount >= 10 &&
      idleArgon2Probe.jwtVerifySampleCount >= 10,
    burstProbesRecorded:
      argon2Probe.burst.dnsLookupSampleCount >= 10 &&
      argon2Probe.burst.jwtVerifySampleCount >= 10,
    argon2QueueWaitObserved: argon2QueueWaitCount > 0,
    probesSucceeded:
      idleArgon2Probe.probeFailures === 0 &&
      argon2Probe.burst.probeFailures === 0,
    chartVerificationCompleted:
      chartProbeAccepted.accepted &&
      argon2Probe.chartVerification?.result === 'sanitized',
    chartStartedAfterQueueWait:
      chartProbeAccepted.queueWaitCount > idleArgon2Probe.queueMetrics.waits,
    chartVerificationOverlappedBurst,
    peakRssWithinAdr0080Gate: argon2ProcessRssPeakBytes <= argon2RssGateBytes,
  };
  argon2Contention = {
    offeredRateRps: argon2BurstRateRps,
    maxConcurrency: argon2MaxConcurrency,
    threadpoolSize: argon2ThreadpoolSize,
    queueMaxLength: 8,
    queueMaxWaitMs: 1000,
    queueWaitCount: argon2QueueWaitCount,
    queueRefusalCount: argon2QueueRefusalCount,
    login: {
      count: login.count,
      p50Ms: login.p50Ms,
      p95Ms: login.p95Ms,
      p99Ms: login.p99Ms,
      errorCount: login.errorCount,
    },
    probes: {
      source:
        'The AIHUB app process measures dns.lookup(benchmark-support) and RS256 jose.jwtVerify every 100ms; p95 uses nearest-rank samples.',
      idle: idleArgon2Probe,
      duringBurst: argon2Probe.burst,
    },
    chartVerification: argon2Probe.chartVerification,
    chartProbeError,
    peakProcessRssBytes: argon2ProcessRssPeakBytes,
    adr0080RssGateBytes: argon2RssGateBytes,
    checks: argon2Checks,
    allChecksPassed: Object.values(argon2Checks).every(Boolean),
  };
  runs.push(argon2Burst);

  /** @type {Record<GradingRouteName, number>} */
  const deadlines = gradingRouteDeadlinesMs;
  const mixedRuns =
    /** @type {import('../support/capacity-benchmark-utils.mjs').BenchmarkRun[]} */ (
      runs.filter((run) => run.workload === 'mixed_grading')
    );
  const mixedSafeRate = highestPassingRate(
    mixedRuns,
    gradingRoutes,
    deadlines,
    minimumGradingSamples,
  );
  const capacityByRoute = Object.fromEntries(
    gradingRoutes.map((name) => [
      name,
      {
        deadlineMs: deadlines[name],
        highestPassingRateRps: highestPassingRate(
          /** @type {import('../support/capacity-benchmark-utils.mjs').BenchmarkRun[]} */ (
            runs.filter((run) => run.workload === name)
          ),
          [name],
          deadlines[name],
          minimumGradingSamples,
        ),
      },
    ]),
  );
  const firstMixedCeiling = mixedRuns.find(
    (run) =>
      !hasCompleteLoadDelivery(run) ||
      !hasMinimumRouteSamples(run, gradingRoutes, minimumGradingSamples) ||
      gradingRoutes.some((name) => {
        const route = run.routes[name];
        return (
          route === undefined ||
          route.count === 0 ||
          route.p99Ms === null ||
          route.p99Ms > deadlines[name] ||
          route.errorCount > 0
        );
      }),
  );
  const lastStageRate = stageRates.at(-1);
  if (lastStageRate === undefined) {
    throw new Error('capacity benchmark needs at least one stage rate');
  }
  const nextOverloadRate = overloadRate(stageRates, lastStageRate);
  process.stdout.write(
    `Running one controlled overload stage at ${nextOverloadRate} offered requests/s...\n`,
  );
  runs.push(
    await runK6({
      appContainerId,
      workload: 'mixed_grading',
      rate: nextOverloadRate,
      routeNames: gradingRoutes,
      runDuration: stageDuration('mixed_grading', nextOverloadRate),
      label: `mixed_grading overload at ${nextOverloadRate} offered requests/s`,
      isOverload: true,
    }),
  );

  if (mixedSafeRate > 0) {
    process.stdout.write(
      `Running post-overload recovery at ${mixedSafeRate} requests/s...\n`,
    );
    recovery = await runK6({
      appContainerId,
      workload: 'mixed_grading',
      rate: mixedSafeRate,
      routeNames: gradingRoutes,
      runDuration: stageDuration('mixed_grading', mixedSafeRate),
      label: `post-overload recovery at ${mixedSafeRate} requests/s`,
      isRecovery: true,
    });
    runs.push(recovery);

    process.stdout.write(
      `Running quota reconciliation and usage reporting under mixed grading at ${mixedSafeRate} requests/s...\n`,
    );
    contention = await runJobContention({
      appContainerId,
      rate: mixedSafeRate,
      routeNames: gradingRoutes,
      runDuration: stageDuration('mixed_grading', mixedSafeRate),
    });
    runs.push(contention.load);
  } else {
    process.stdout.write(
      'Skipping recovery and job contention: no mixed-grading stage passed its delivery and latency thresholds.\n',
    );
  }

  await new Promise((resolve) => setTimeout(resolve, 1100));
  statsWatcher?.stop();
  hostWatcher?.stop();

  const containerImages = await dockerImageIdentities();
  const report = {
    benchmark: {
      ...runProvenance(dockerInfo),
      completedAt: new Date().toISOString(),
      redis: {
        configuredRoundTripLatencyMs: redisRttMs,
        oneWayDelayMs: redisRttMs / 2,
        proxy:
          'local TCP proxy; 30ms in each direction at the default 60ms RTT',
      },
      downstreamStub: {
        latencyMs: stubLatencyMs,
        errorRate: stubErrorRate,
        fixtures: [
          'test/fixtures/ai-writing/grade-task1.response.json',
          'test/fixtures/ai-writing/grade-task2.response.json',
          'test/fixtures/ai-speaking/grading.response.json',
        ],
      },
      containerImages,
      generator: {
        runner: 'grafana/k6:0.54.0',
        placement:
          'separate Docker container on the isolated benchmark network',
        maxVUs,
        harnessSnapshots: harnessSnapshots.map((folder) =>
          path.relative(
            repositoryRoot,
            path.join(harnessSnapshotDirectory, folder),
          ),
        ),
      },
      configuration: {
        stageRatesRps: stageRates,
        minimumHoldDuration: duration,
        minimumGradingSamples,
        gradingRouteDeadlinesMs: deadlines,
        highestPassingRateByGradingRoute: capacityByRoute,
        mixedGradingWeights: {
          writingTask1: 0.25,
          writingTask2: 0.25,
          speakingMultipart: 0.25,
          speakingJson: 0.25,
        },
        syntheticOrganizations: 8,
        maxConcurrentPerOrganization: 20,
        syntheticPreverifiedMfaDisabledUsers: seededUserCount,
        syntheticUsageRows: 100000,
        passwordHash: 'Argon2id m=65536,t=3,p=1',
        argon2MaxConcurrency,
        argon2ThreadpoolSize,
        argon2BurstRateRps,
      },
      thresholds: {
        gradingP99Ms: deadlines,
        appCpuLimitCores: appCpuLimit,
        appMemoryLimitBytes,
        appCpuPercentOfLimit: 80,
        appMemoryPercentOfLimit: 80,
        postgresqlPoolWaitingClients: 0,
        downstreamQueuedPeakLimit: maxVUs,
        hostCpuPercent: 80,
        hostMemoryPercentUsed: 80,
        stubErrorRate: stubErrorRate,
      },
      firstMixedGradingCeiling:
        firstMixedCeiling === undefined
          ? {
              reached: false,
              details:
                'No mixed stage exceeded a grading deadline, returned an API error, failed to deliver its offered load, or fell below the grading-route sample minimum.',
            }
          : {
              reached: true,
              offeredRateRps: firstMixedCeiling.offeredRateRps,
              failureReason: !hasMinimumRouteSamples(
                firstMixedCeiling,
                gradingRoutes,
                minimumGradingSamples,
              )
                ? 'insufficient_route_samples'
                : !hasCompleteLoadDelivery(firstMixedCeiling)
                  ? 'incomplete_load_delivery'
                  : 'deadline_or_route_error',
              sampleAdequacy: firstMixedCeiling.sampleAdequacy,
              routeResults: firstMixedCeiling.routes,
            },
      recovery:
        recovery === undefined
          ? {
              available: false,
              reason:
                'No mixed-grading stage passed its delivery and latency thresholds.',
            }
          : { available: true, offeredRateRps: recovery.offeredRateRps },
      jobContention:
        contention === undefined
          ? {
              available: false,
              reason:
                'No mixed-grading stage passed its delivery and latency thresholds.',
            }
          : {
              available: true,
              jobs: contention.jobs,
              thresholds: contention.thresholds,
              hostWideLockDefersCompetingJobs:
                contention.hostWideLockDefersCompetingJobs,
            },
    },
    argon2Contention,
    runs,
    sampledResources: {
      appContainer: statsWatcher?.samples ?? [],
      host: hostWatcher?.samples ?? [],
      appContainerPeak: peak(statsWatcher?.samples ?? []),
      hostPeak: peak(hostWatcher?.samples ?? []),
    },
    note: 'Isolated workload only. It is not an exact capacity claim for the shared 2-vCPU Production host.',
  };
  // A run whose acceptance checks failed is not a repetition, so it never
  // takes the results.json name the repetitions summary reads.
  const adaptive = adaptiveConcurrencyChecks(runs, maxVUs);
  const acceptanceErrors = [];
  if (!argon2Contention.allChecksPassed) {
    acceptanceErrors.push('Argon2 contention acceptance checks did not pass');
  }
  if (!adaptive.allPassed) {
    acceptanceErrors.push(
      adaptive.limiterEngaged
        ? 'Downstream queue peak exceeded the adaptive-concurrency bound'
        : 'The adaptive concurrency limiter refused nothing under the degraded stub',
    );
  }
  const reportWithChecks = {
    ...report,
    benchmark: {
      ...report.benchmark,
      adaptiveConcurrency: adaptive,
      ...(acceptanceErrors.length > 0
        ? { error: acceptanceErrors.join('; ') }
        : {}),
    },
  };
  const resultPath = path.join(
    artifactDirectory,
    acceptanceErrors.length === 0 ? 'results.json' : 'partial-results.json',
  );
  await writeFile(resultPath, `${JSON.stringify(reportWithChecks, null, 2)}\n`);
  process.stdout.write(`Benchmark report written to ${resultPath}\n`);
  if (acceptanceErrors.length > 0) {
    process.stderr.write(`${acceptanceErrors.join('; ')}\n`);
    process.exitCode = 1;
  }
}

/** @param {string} value @returns {number} */
function positiveInteger(value) {
  if (!/^\d+$/.test(value))
    throw new Error('benchmark setting must be an integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('benchmark setting must be a positive safe integer');
  }
  return parsed;
}

/** @param {string} value @returns {number[]} */
function positiveIntegerList(value) {
  const items = value.split(',').map((item) => positiveInteger(item));
  if (new Set(items).size !== items.length) {
    throw new Error('benchmark rate stages must be unique');
  }
  return items;
}

/** @param {BenchmarkWorkload} workload @param {number} rate */
function stageDuration(workload, rate) {
  const seconds = minimumGradingHoldSeconds(
    workload,
    rate,
    minimumGradingSamples,
    Number.parseInt(duration, 10),
  );
  return `${seconds}s`;
}

/** @returns {string} */
function gitRevision() {
  if (
    runSync('git', ['status', '--porcelain', '--untracked-files=all']).trim()
  ) {
    throw new Error(
      'capacity benchmark requires a clean Git working tree so the image matches its revision',
    );
  }
  const result = runSync('git', ['rev-parse', 'HEAD']);
  return result.trim();
}

/** @param {string} command @param {string[]} args @returns {string} */
function runSync(command, args) {
  const result = spawnSync(command, args, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(
      (result.error?.message ?? '') !== ''
        ? result.error?.message
        : (result.stderr ?? '') !== ''
          ? result.stderr
          : `${command} failed`,
    );
  }
  return result.stdout;
}

/** @param {string[]} args @param {import('./capacity-benchmark-process.mjs').RunProcessOptions} [options] */
async function dockerCompose(args, options = {}) {
  return runProcess('docker', [...composePrefix, ...args], {
    ...options,
    env: benchmarkEnvironment,
  });
}

/**
 * @param {string} containerId
 * @param {'/reset' | '/burst' | '/chart' | '/stop'} pathName
 * @returns {Promise<Record<string, unknown>>}
 */
async function postArgon2Probe(containerId, pathName) {
  const url = `http://127.0.0.1:39117${pathName}`;
  const script = `fetch(${JSON.stringify(url)}, { method: 'POST' }).then(async (response) => { const body = await response.text(); if (!response.ok) throw new Error(body); process.stdout.write(body); }).catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });`;
  const result = await runProcess(
    'docker',
    ['exec', '-e', 'NODE_OPTIONS=', containerId, 'node', '-e', script],
    { env: benchmarkEnvironment },
  );
  const parsed = /** @type {unknown} */ (JSON.parse(result.stdout));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Argon2 contention probe returned an invalid response');
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/** @param {string} containerId */
async function resetArgon2Probe(containerId) {
  const { phase } = await postArgon2Probe(containerId, '/reset');
  if (typeof phase !== 'string') {
    throw new Error('Argon2 contention probe returned an invalid response');
  }
}

/** @param {string} containerId @returns {Promise<Argon2ChartResponse>} */
async function startArgon2ChartProbe(containerId) {
  const { accepted, queueWaitCount, startedAt } = await postArgon2Probe(
    containerId,
    '/chart',
  );
  if (
    accepted !== true ||
    typeof queueWaitCount !== 'number' ||
    typeof startedAt !== 'string'
  ) {
    throw new Error('Argon2 contention probe returned an invalid response');
  }
  return { accepted, queueWaitCount, startedAt };
}

/** @param {string} containerId @returns {Promise<Argon2BurstResponse>} */
async function startArgon2BurstProbe(containerId) {
  const body = await postArgon2Probe(containerId, '/burst');
  return {
    ...parseProbeSamples(body),
    queueMetrics: parseQueueMetrics(body.queueMetrics),
  };
}

/** @param {string} containerId @returns {Promise<Argon2StopResponse>} */
async function stopArgon2Probe(containerId) {
  const body = await postArgon2Probe(containerId, '/stop');
  return {
    idle: parseProbeSamples(body.idle),
    burst: parseProbeSamples(body.burst),
    chartVerification: parseChartVerification(body.chartVerification),
    queueMetrics: parseQueueMetrics(body.queueMetrics),
  };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {ProbeSamples} */
function parseProbeSamples(value) {
  if (
    !isRecord(value) ||
    typeof value.dnsLookupSampleCount !== 'number' ||
    (typeof value.dnsLookupP95Ms !== 'number' &&
      value.dnsLookupP95Ms !== null) ||
    typeof value.jwtVerifySampleCount !== 'number' ||
    (typeof value.jwtVerifyP95Ms !== 'number' &&
      value.jwtVerifyP95Ms !== null) ||
    typeof value.probeFailures !== 'number' ||
    typeof value.processRssPeakBytes !== 'number'
  ) {
    throw new Error('invalid Argon2 probe samples');
  }
  const samples = /** @type {ProbeSamples} */ (value);
  return {
    dnsLookupSampleCount: samples.dnsLookupSampleCount,
    dnsLookupP95Ms: samples.dnsLookupP95Ms,
    jwtVerifySampleCount: samples.jwtVerifySampleCount,
    jwtVerifyP95Ms: samples.jwtVerifyP95Ms,
    probeFailures: samples.probeFailures,
    processRssPeakBytes: samples.processRssPeakBytes,
  };
}

/** @param {unknown} value @returns {Argon2QueueMetrics} */
function parseQueueMetrics(value) {
  if (
    !isRecord(value) ||
    typeof value.waits !== 'number' ||
    typeof value.refusals !== 'number'
  ) {
    throw new Error('invalid Argon2 queue metrics');
  }
  return { waits: value.waits, refusals: value.refusals };
}

/** @param {unknown} value @returns {Argon2ChartVerification} */
function parseChartVerification(value) {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    typeof value.startedAt !== 'string' ||
    typeof value.completedAt !== 'string' ||
    typeof value.result !== 'string'
  ) {
    throw new Error('Argon2 contention probe returned an invalid chart result');
  }
  return {
    startedAt: value.startedAt,
    completedAt: value.completedAt,
    result: value.result,
  };
}

/** @param {unknown} value @returns {value is K6Summary} */
function isK6Summary(value) {
  if (!isRecord(value) || !isRecord(value.metrics)) return false;
  return Object.values(value.metrics).every(
    (metric) =>
      metric === undefined ||
      (isRecord(metric) &&
        (metric.values === undefined || isRecord(metric.values))),
  );
}

/** @param {unknown} value @returns {value is StubStats} */
function isStubStats(value) {
  return (
    isRecord(value) &&
    (typeof value.errors === 'number' ||
      (isRecord(value.errors) &&
        Object.values(value.errors).every(
          (count) => typeof count === 'number',
        ))) &&
    typeof value.redisRoundTripDelayMs === 'number'
  );
}

// Samples keep accumulating while the probe refuses to start the burst, so a
// slow idle window gets more time instead of discarding the stages already run.
/** @param {string} containerId @returns {Promise<Argon2BurstResponse>} */
async function waitForIdleProbeSamples(containerId) {
  for (let attempt = 1; ; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    try {
      return await startArgon2BurstProbe(containerId);
    } catch (error) {
      if (
        attempt >= 6 ||
        !(error instanceof Error) ||
        !error.message.includes('insufficient idle probe')
      ) {
        throw error;
      }
    }
  }
}

/** @returns {Promise<string>} */
async function waitForHealthyApp() {
  const containerId = (
    await dockerCompose(['ps', '-q', 'aihub'])
  ).stdout.trim();
  if (containerId.length === 0)
    throw new Error('AIHUB container was not created');
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const health = await runProcess(
      'docker',
      ['inspect', '--format', '{{.State.Health.Status}}', containerId],
      { env: benchmarkEnvironment },
    ).catch(() => ({ stdout: '' }));
    if (health.stdout.trim() === 'healthy') return containerId;
    if (health.stdout.trim() === 'unhealthy') {
      const logs = await dockerCompose([
        'logs',
        '--no-color',
        '--tail',
        '30',
        'aihub',
      ]).catch((error) => ({
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      }));
      throw new Error(
        `AIHUB benchmark container became unhealthy:\n${lastLines(`${logs.stdout}${logs.stderr}`, 30)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error('AIHUB did not become healthy within 120 seconds');
}

/**
 * Waits until the app is under no process pressure and queues nothing. Process
 * pressure outlasts the load that started it by at least 20 s, so the next
 * stage would otherwise be refused for the previous stage's load.
 * @param {string} containerId
 */
async function waitForQuietApp(containerId) {
  const script = `
    const appMetricsAreQuiet = ${appMetricsAreQuiet.toString()};
    const values = (text, name) => text.split('\\n')
      .filter((line) => line.startsWith(name + '{') || line.startsWith(name + ' '))
      .map((line) => Number(line.slice(line.lastIndexOf(' ') + 1)));
    const poll = async () => {
      const deadline = Date.now() + 120000;
      for (;;) {
        const text = await (await fetch('http://127.0.0.1:3000/metrics')).text();
        const pressure = values(text, 'aihub_process_pressure_active');
        const queued = values(text, 'aihub_downstream_pool_queued');
        if (appMetricsAreQuiet(pressure, queued)) return;
        if (Date.now() > deadline) {
          throw new Error('AIHUB did not go quiet: pressure ' + pressure + ', queued ' + queued);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };
    poll().catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });`;
  await runProcess(
    'docker',
    ['exec', '-e', 'NODE_OPTIONS=', containerId, 'node', '-e', script],
    { env: benchmarkEnvironment },
  );
}

/** @returns {Promise<DockerInfo>} */
async function readDockerInfo() {
  const result = await runProcess(
    'docker',
    ['info', '--format', '{{json .}}'],
    { env: benchmarkEnvironment },
  );
  const parsed = /** @type {unknown} */ (JSON.parse(result.stdout.trim()));
  if (
    !isRecord(parsed) ||
    typeof parsed.NCPU !== 'number' ||
    typeof parsed.MemTotal !== 'number' ||
    typeof parsed.ServerVersion !== 'string'
  ) {
    throw new Error('Docker returned incomplete engine information');
  }
  return {
    NCPU: parsed.NCPU,
    MemTotal: parsed.MemTotal,
    ServerVersion: parsed.ServerVersion,
  };
}

/** @param {string} containerId @returns {Promise<number>} */
async function dockerCpuLimit(containerId) {
  const result = await runProcess(
    'docker',
    ['inspect', '--format', '{{.HostConfig.NanoCpus}}', containerId],
    { timeout: 30_000, env: benchmarkEnvironment },
  );
  const cpus = Number(result.stdout.trim()) / 1e9;
  if (!(cpus > 0)) throw new Error('the AIHUB container has no CPU limit');
  return cpus;
}

/** @param {string} containerId @returns {Promise<number>} */
async function dockerRestartCount(containerId) {
  const result = await runProcess(
    'docker',
    ['inspect', '--format', '{{.RestartCount}}', containerId],
    {
      timeout: 30_000,
      killProcessGroup: true,
      killSignal: 'SIGKILL',
      env: benchmarkEnvironment,
    },
  );
  const count = Number(result.stdout.trim());
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('could not read AIHUB container restart count');
  }
  return count;
}

/** @returns {Promise<Array<{reference: string, imageId: string, repositoryDigests: string[]}>>} */
async function dockerImageIdentities() {
  const { stdout } = await dockerCompose(['config', '--images']);
  const references = stdout.trim().split(/\r?\n/);
  return Promise.all(
    references.map(async (reference) => {
      const result = await runProcess(
        'docker',
        [
          'image',
          'inspect',
          '--format',
          '{{.Id}} {{json .RepoDigests}}',
          reference,
        ],
        { env: benchmarkEnvironment },
      );
      return parseDockerImageIdentity(reference, result.stdout.trim());
    }),
  );
}

/**
 * @param {{appContainerId: string, workload: BenchmarkWorkload, rate: number, routeNames: BenchmarkRouteName[], runDuration: string, label: string, onLoadFinished?: (time: number) => void, onLoadStarted?: (time: number) => void, isOverload?: boolean, isRecovery?: boolean}} options
 * @returns {Promise<BenchmarkRun & Record<string, unknown> & {processRssPeakBytes: number | null, postgresPoolWaitingPeak: Record<string, number>, appContainerResourcePeak: ResourcePeak & {cpuPercentOfLimit: number | null, memoryPercentOfLimit: number | null}, hostResourcePeak: ResourcePeak & {memoryPercentUsed: number | null}}>}
 */
async function runK6({
  appContainerId,
  workload,
  rate,
  routeNames,
  runDuration,
  label,
  onLoadFinished,
  onLoadStarted,
  isOverload = false,
  isRecovery = false,
}) {
  // Recovery measures the app straight after the overload stage.
  if (!isRecovery) await waitForQuietApp(appContainerId);
  if (routeNames.includes('refresh')) {
    await dockerCompose(
      [
        'run',
        '--rm',
        '--no-deps',
        'seed',
        'node',
        'scripts/ops/capacity-benchmark/runner/capacity-benchmark-reset-refresh-tokens.mjs',
      ],
      { timeout: 60_000, killProcessGroup: true, killSignal: 'SIGKILL' },
    );
  }
  const restartCountBefore = await dockerRestartCount(appContainerId);
  const startMs = Date.now();
  const startIso = new Date(startMs).toISOString();
  const loadStartMarker = 'BENCHMARK_LOAD_STARTED';
  let loadStartSignaled = false;
  // k6 sends console output to stderr unless --log-output redirects it, so scan
  // both streams for the readiness marker.
  /** @returns {(chunk: string) => void} */
  const loadStartScanner = () => {
    let markerTail = '';
    return (chunk) => {
      if (onLoadStarted === undefined || loadStartSignaled) return;
      const state = appendStreamingMarkerChunk(
        markerTail,
        chunk,
        loadStartMarker,
      );
      markerTail = state.tail;
      if (state.found) {
        loadStartSignaled = true;
        onLoadStarted(Date.now());
      }
    };
  };
  const result = await dockerCompose(
    [
      'run',
      '--rm',
      '-e',
      `WORKLOAD=${workload}`,
      '-e',
      `RATE=${rate}`,
      '-e',
      `DURATION=${runDuration}`,
      '-e',
      `MAX_VUS=${maxVUs}`,
      '-e',
      `IS_RECOVERY=${isRecovery}`,
      'k6',
      'run',
      '/harness/k6/capacity-benchmark-k6.js',
    ],
    {
      timeout: k6ProcessTimeoutMs(Number.parseInt(runDuration, 10)),
      killProcessGroup: true,
      killSignal: 'SIGKILL',
      onStdout: loadStartScanner(),
      onStderr: loadStartScanner(),
    },
  );
  const endMs = Date.now();
  onLoadFinished?.(endMs);
  const output = `${result.stdout}\n${result.stderr}`;
  const summaryValue = jsonAfterPrefix(output, 'BENCHMARK_SUMMARY_JSON ');
  const stubValue = jsonAfterPrefix(output, 'BENCHMARK_STUB_STATS ');
  if (!isK6Summary(summaryValue) || !isStubStats(stubValue)) {
    await writeFile(
      path.join(artifactDirectory, `k6-output-${Date.now()}.txt`),
      output,
    ).catch(() => undefined);
    throw new Error(
      `${label}: k6 did not return its summary and stub counters (output ${output.length} bytes, summary marker ${output.includes('BENCHMARK_SUMMARY_JSON ')}, stub marker ${output.includes('BENCHMARK_STUB_STATS ')})\n${lastLines(result.stdout, 20)}\n${lastLines(result.stderr, 20)}`,
    );
  }
  const summary = summaryValue;
  const stub = stubValue;
  const logs = await requestTimingLogs(appContainerId, startIso, startMs);
  const routeResults = Object.fromEntries(
    routeNames.map((name) => [
      name,
      routeSummary(
        summary.metrics,
        name,
        logs[name],
        Number.parseInt(runDuration, 10),
        isRecovery,
      ),
    ]),
  );
  const requestCount = Object.values(routeResults).reduce(
    (sum, route) => sum + route.count,
    0,
  );
  for (const route of Object.values(routeResults)) {
    route.responseShare =
      requestCount === 0 ? null : route.count / requestCount;
  }
  const appSamples = samplesInWindow(
    statsWatcher?.samples ?? [],
    startMs,
    endMs,
  );
  const hostSamples = samplesInWindow(
    hostWatcher?.samples ?? [],
    startMs,
    endMs,
  );
  const appResourcePeak = peak(appSamples);
  const hostResourcePeak = peak(hostSamples);
  const restartCountAfter = await dockerRestartCount(appContainerId);
  const pathSamples = Object.fromEntries(
    routeNames
      .filter(isGradingRouteName)
      .map((name) => [
        name,
        gradedPathSampleAdequacy(
          name,
          routeResults[name].timingsByPath,
          minimumGradingSamples,
        ),
      ]),
  );
  const pathSamplesAdequate = Object.values(pathSamples).every((paths) =>
    Object.values(paths).every(({ status }) => status === 'sufficient'),
  );

  return {
    workload,
    label,
    offeredRateRps: rate,
    holdDuration: runDuration,
    completedRequests: requestCount,
    completedRateRps: round(requestCount / Number.parseInt(runDuration, 10), 2),
    droppedIterations:
      metricValue(summary.metrics, 'dropped_iterations', 'count') ?? 0,
    routes: routeResults,
    organizations: organizationLatencies(summary.metrics),
    probes: {
      health: probeSummary(
        summary.metrics,
        'health',
        Number.parseInt(runDuration, 10),
      ),
      readiness: probeSummary(
        summary.metrics,
        'readiness',
        Number.parseInt(runDuration, 10),
      ),
    },
    sampleAdequacy: {
      minimumSamples: minimumGradingSamples,
      status: routeNames.some(isGradingRouteName)
        ? hasMinimumRouteSamples(
            { routes: routeResults },
            /** @type {BenchmarkRouteName[]} */ (
              routeNames.filter(isGradingRouteName)
            ),
            minimumGradingSamples,
          ) && pathSamplesAdequate
          ? 'sufficient'
          : 'inconclusive'
        : 'not_applicable',
      routes: Object.fromEntries(
        routeNames.map((name) => [
          name,
          isGradingRouteName(name)
            ? {
                count: routeResults[name].count,
                status:
                  routeResults[name].count >= minimumGradingSamples
                    ? 'sufficient'
                    : 'inconclusive',
              }
            : { count: routeResults[name].count, status: 'not_applicable' },
        ]),
      ),
      paths: pathSamples,
    },
    appResourceSampleCount: appSamples.length,
    hostResourceSampleCount: hostSamples.length,
    injectedStubErrors: stub.errors,
    processRssPeakBytes: /** @type {number | null} */ (
      metricValue(summary.metrics, 'benchmark_process_rss_bytes')
    ),
    processHeapPeakBytes: /** @type {number | null} */ (
      metricValue(summary.metrics, 'benchmark_process_heap_bytes')
    ),
    eventLoopLagPeakSeconds: metricValue(
      summary.metrics,
      'benchmark_event_loop_lag_seconds',
    ),
    processPressureEventLoopCpu: summarizeProcessPressureCpuHistogram(
      summary.metrics,
    ),
    postgresPoolWaitingPeak: poolWaitingPeaks(summary.metrics),
    downstreamQueuedPeak: downstreamQueuePeaks(summary.metrics),
    fairQueueDepthPeak: metricValue(
      summary.metrics,
      'benchmark_fair_queue_depth',
    ),
    downstreamRefusedTotal: downstreamRefusalTotals(summary.metrics),
    redisRttMs: stub.redisRoundTripDelayMs,
    isOverload,
    isRecovery,
    restartCount: restartCountAfter,
    restartsDuringRun: Math.max(0, restartCountAfter - restartCountBefore),
    appContainerResourcePeak: {
      ...appResourcePeak,
      cpuPercentOfLimit:
        typeof appResourcePeak.cpuPercent === 'number'
          ? round((appResourcePeak.cpuPercent / (appCpuLimit * 100)) * 100, 2)
          : null,
      memoryPercentOfLimit:
        typeof appResourcePeak.memoryBytes === 'number'
          ? round((appResourcePeak.memoryBytes / appMemoryLimitBytes) * 100, 2)
          : null,
    },
    hostResourcePeak: {
      ...hostResourcePeak,
      memoryPercentUsed:
        typeof hostResourcePeak.usedMemoryBytes === 'number'
          ? round((hostResourcePeak.usedMemoryBytes / os.totalmem()) * 100, 2)
          : null,
    },
  };
}

/**
 * Reads the per-Organization samples k6 tags on every graded response. Only
 * organizations present in the run are emitted, so the report stays bounded.
 *
 * @param {MetricSet} metrics @returns {BenchmarkOrganizationLatency[]}
 */
function organizationLatencies(metrics) {
  /** @type {Map<string, BenchmarkOrganizationLatency>} */
  const totals = new Map();
  /** @param {Record<string, string | undefined>} labels */
  const entryFor = (labels) => {
    const organizationId = labels.organization;
    const route = labels.route;
    if (organizationId === undefined || route === undefined) return undefined;
    const key = `${organizationId} ${route}`;
    const existing = totals.get(key);
    if (existing !== undefined) return existing;
    const created = {
      organizationId,
      route,
      count: 0,
      errorCount: 0,
      p99Ms: null,
    };
    totals.set(key, created);
    return created;
  };
  for (const sample of taggedMetricValues(metrics, 'benchmark_org_responses')) {
    const entry = entryFor(sample.labels);
    const count = sample.values.count;
    if (entry !== undefined && typeof count === 'number') entry.count += count;
  }
  for (const sample of taggedMetricValues(metrics, 'benchmark_org_errors')) {
    const entry = entryFor(sample.labels);
    const count = sample.values.count;
    if (entry !== undefined && typeof count === 'number')
      entry.errorCount += count;
  }
  for (const sample of taggedMetricValues(
    metrics,
    'benchmark_org_accepted_latency',
  )) {
    const entry = entryFor(sample.labels);
    const p99 = sample.values['p(99)'];
    // k6 reports 0 for a declared series that never took a sample.
    if (
      entry !== undefined &&
      typeof p99 === 'number' &&
      sample.values.count !== 0
    ) {
      entry.p99Ms = p99;
    }
  }
  return [...totals.values()].filter(({ count }) => count > 0);
}

/** @param {MetricSet} metrics @param {BenchmarkRouteName} name @param {RequestTiming | undefined} logTiming @param {number} durationSeconds @param {boolean} [isRecovery] @returns {RouteResult} */
function routeSummary(metrics, name, logTiming, durationSeconds, isRecovery) {
  const latency = metrics[`benchmark_latency_${name}`]?.values ?? {};
  const routePaths = {
    writing_task1: '/v1/ielts/writing/task1/grade',
    writing_task2: '/v1/ielts/writing/task2/grade',
    speaking_multipart: '/v1/ielts/speaking/grading',
    speaking_json: '/v1/ielts/speaking/grading-json',
    login: '/v1/auth/login',
    refresh: '/v1/auth/refresh',
    web_session_exchange: '/v1/auth/web-sessions/exchange',
  };
  const pathName = routePaths[name];
  const p99Ms = finite(latency['p(99)']);
  const p95Ms = finite(latency['p(95)']);
  const accepted = metrics[`benchmark_accepted_latency_${name}`]?.values ?? {};
  const timing = logTiming ?? {
    totalMs: [],
    admissionMs: [],
    completionMs: [],
    paths: {},
    errorsByCode: {},
  };
  /** @type {RouteResult} */
  const result = {
    path: pathName,
    count:
      metricValue(metrics, `benchmark_api_responses_${name}`, 'count') ?? 0,
    p50Ms: finite(latency.med),
    p95Ms,
    p99Ms,
    acceptedLatencyMs: {
      p50: finite(accepted.med),
      p95: finite(accepted['p(95)']),
      p99: finite(accepted['p(99)']),
    },
    errorCount:
      metricValue(metrics, `benchmark_api_errors_${name}`, 'count') ?? 0,
    // Keyed `<http_status> <error_code>` from the gateway's completion log;
    // transport errors never reached it, so they are counted separately.
    errorsByCode: timing.errorsByCode,
    transportErrorCount:
      metricValue(metrics, `benchmark_api_transport_errors_${name}`, 'count') ??
      0,
    correctedTotalMs: percentileSet(timing.totalMs),
    admissionMs: percentileSet(timing.admissionMs),
    completionMs: percentileSet(timing.completionMs),
    timingsByPath: summarizeGradedPathTimings(timing.paths),
    downstreamMs: {
      p50: finite(metrics[`benchmark_downstream_${name}`]?.values?.med),
      p95: finite(metrics[`benchmark_downstream_${name}`]?.values?.['p(95)']),
      p99: finite(metrics[`benchmark_downstream_${name}`]?.values?.['p(99)']),
    },
    gatewayTotalMs: {
      p50: finite(metrics[`benchmark_gateway_total_${name}`]?.values?.med),
      p95: finite(
        metrics[`benchmark_gateway_total_${name}`]?.values?.['p(95)'],
      ),
      p99: finite(
        metrics[`benchmark_gateway_total_${name}`]?.values?.['p(99)'],
      ),
    },
  };
  if (isGradingRouteName(name)) {
    const goodputCount =
      metricValue(metrics, `benchmark_api_goodput_${name}`, 'count') ?? 0;
    result.goodput = {
      count: goodputCount,
      requestsPerSecond: round(goodputCount / durationSeconds, 2),
      deadlineMs: gradingRouteDeadlinesMs[name],
    };
    if (isRecovery === true) {
      result.goodputBySecond = goodputCountsBySecond(
        metrics,
        name,
        durationSeconds,
      );
    }
  }
  return result;
}

/** @param {MetricSet} metrics @param {'health' | 'readiness'} name @param {number} expectedSamples @returns {ProbeResult} */
function probeSummary(metrics, name, expectedSamples) {
  const prefix = `benchmark_probe_latency_${name}`;
  const count = metricValue(metrics, prefix, 'count') ?? 0;
  return {
    count,
    failures:
      metricValue(metrics, `benchmark_probe_failures_${name}`, 'count') ?? 0,
    missedSamples: Math.max(0, expectedSamples - count),
    ...(name === 'readiness'
      ? {
          failuresByCause: Object.fromEntries(
            readinessFailureCauses.map((cause) => [
              cause,
              metricValue(
                metrics,
                `benchmark_readiness_failure_${cause}`,
                'count',
              ) ?? 0,
            ]),
          ),
        }
      : {}),
    latencyMs: {
      p50: finite(metrics[prefix]?.values?.med),
      p95: finite(metrics[prefix]?.values?.['p(95)']),
      p99: finite(metrics[prefix]?.values?.['p(99)']),
    },
  };
}

/** @param {string} containerId @param {string} since @param {number} sinceMs @returns {Promise<Partial<Record<BenchmarkRouteName, RequestTiming>>>} */
async function requestTimingLogs(containerId, since, sinceMs) {
  const output = await runProcess(
    'docker',
    ['logs', `--since=${since}`, containerId],
    {
      timeout: 60_000,
      killProcessGroup: true,
      killSignal: 'SIGKILL',
      env: benchmarkEnvironment,
    },
  ).catch(() => ({ stdout: '' }));
  /** @type {Partial<Record<BenchmarkRouteName, RequestTiming>>} */
  const results = {};
  /** @type {Record<string, BenchmarkRouteName>} */
  const byPath = {
    '/v1/ielts/writing/task1/grade': 'writing_task1',
    '/v1/ielts/writing/task2/grade': 'writing_task2',
    '/v1/ielts/speaking/grading': 'speaking_multipart',
    '/v1/ielts/speaking/grading-json': 'speaking_json',
    '/v1/auth/login': 'login',
    '/v1/auth/refresh': 'refresh',
    '/v1/auth/web-sessions/exchange': 'web_session_exchange',
  };
  for (const line of output.stdout.split(/\r?\n/)) {
    const start = line.indexOf('{');
    if (start < 0) continue;
    /** @type {unknown} */
    let parsedEvent;
    try {
      parsedEvent = JSON.parse(line.slice(start));
    } catch {
      continue;
    }
    if (!isRecord(parsedEvent)) continue;
    const event = parsedEvent;
    const timeMs =
      typeof event.time === 'number'
        ? event.time
        : typeof event.time === 'string'
          ? Date.parse(event.time)
          : Number.NaN;
    if (!Number.isFinite(timeMs) || timeMs < sinceMs) continue;
    /** @type {Record<string, BenchmarkRouteName>} */
    const operationToRoute = {
      'writing.task1.grade': 'writing_task1',
      'writing.task2.grade': 'writing_task2',
      'speaking.grading': 'speaking_multipart',
      'speaking.grading-json': 'speaking_json',
    };
    const name =
      (typeof event.operation === 'string'
        ? operationToRoute[event.operation]
        : undefined) ??
      (typeof event.route === 'string' ? byPath[event.route] : undefined);
    if (name === undefined) continue;
    const record = (results[name] ??= {
      totalMs: [],
      admissionMs: [],
      completionMs: [],
      paths: {},
      errorsByCode: {},
    });
    if (
      typeof event.http_status === 'number' &&
      Number.isInteger(event.http_status) &&
      event.http_status >= 400
    ) {
      const errorCode =
        typeof event.error_code === 'string'
          ? event.error_code
          : 'NO_ERROR_CODE';
      const key = `${event.http_status} ${errorCode}`;
      record.errorsByCode[key] = (record.errorsByCode[key] ?? 0) + 1;
    }
    if (typeof event.total_ms === 'number' && Number.isFinite(event.total_ms))
      record.totalMs.push(event.total_ms);
    if (
      typeof event.admission_ms === 'number' &&
      Number.isFinite(event.admission_ms)
    ) {
      record.admissionMs.push(event.admission_ms);
    }
    if (
      typeof event.completion_ms === 'number' &&
      Number.isFinite(event.completion_ms)
    ) {
      record.completionMs.push(event.completion_ms);
    }
    if (
      (event.identity_mode === 'declared_id' ||
        event.identity_mode === 'signed_assertion') &&
      (event.retry_budget === 'keyed_writing' || event.retry_budget === 'none')
    ) {
      const path = `${event.identity_mode}:${event.retry_budget}`;
      const sample = (record.paths[path] ??= {
        admissionMs: [],
        completionMs: [],
      });
      if (
        typeof event.admission_ms === 'number' &&
        Number.isFinite(event.admission_ms)
      ) {
        sample.admissionMs.push(event.admission_ms);
      }
      if (
        typeof event.completion_ms === 'number' &&
        Number.isFinite(event.completion_ms)
      ) {
        sample.completionMs.push(event.completion_ms);
      }
    }
  }
  return results;
}

/** @param {MetricSet} metrics @returns {Record<string, number>} */
function poolWaitingPeaks(metrics) {
  const peak = metricValue(metrics, 'benchmark_postgres_waiting');
  return peak === null ? {} : { allPools: peak };
}

/** @param {MetricSet} metrics @returns {Record<string, number>} */
function downstreamQueuePeaks(metrics) {
  const peak = metricValue(metrics, 'benchmark_downstream_queued');
  return peak === null ? {} : { allOrigins: peak };
}

/** @param {MetricSet} metrics @returns {Record<string, number>} */
function downstreamRefusalTotals(metrics) {
  const total = metricValue(metrics, 'benchmark_downstream_limit_dropped');
  return total === null ? {} : { allOrigins: total };
}

/** @param {unknown} value @returns {number | null} */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? round(value, 2)
    : null;
}

/** @param {number[]} values */
function percentileSet(values) {
  if (values.length === 0) return { count: 0, p50: null, p95: null, p99: null };
  const sorted = [...values].sort((a, b) => a - b);
  /** @param {number} fraction */
  const percentile = (fraction) =>
    sorted[Math.ceil(fraction * sorted.length) - 1];
  return {
    count: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

/** @param {number} value @param {number} [decimals] */
function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** @param {string} containerId @returns {{samples: Array<{at: string, cpuPercent: number, memoryBytes: number | null}>, stop: () => void}} */
function watchDockerStats(containerId) {
  /** @type {Array<{at: string, cpuPercent: number, memoryBytes: number | null}>} */
  const samples = [];
  const child = spawn(
    'docker',
    ['stats', '--format', '{{json .}}', containerId],
    {
      cwd: repositoryRoot,
      env: benchmarkEnvironment,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  let buffer = '';
  child.stdout?.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    const lines = buffer.split(/[\r\n]+/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        samples.push({
          at: new Date().toISOString(),
          ...parseDockerStats(line),
        });
      } catch {
        // A Docker stats header is not a sample.
      }
    }
  });
  return {
    samples,
    stop: () => {
      // The stats CLI can outlive Compose teardown and keep Node's pipe open.
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.unref();
    },
  };
}

/** @returns {{samples: HostSample[], stop: () => void}} */
function watchHostResources() {
  /** @type {HostSample[]} */
  const samples = [];
  let previous = cpuTimes();
  const sample = () => {
    const current = cpuTimes();
    const idleDelta = current.idle - previous.idle;
    const totalDelta = current.total - previous.total;
    previous = current;
    samples.push({
      at: new Date().toISOString(),
      cpuPercent:
        totalDelta > 0 ? round((1 - idleDelta / totalDelta) * 100, 2) : null,
      usedMemoryBytes: os.totalmem() - os.freemem(),
      freeMemoryBytes: os.freemem(),
    });
  };
  sample();
  const timer = setInterval(sample, 1000);
  timer.unref();
  return { samples, stop: () => clearInterval(timer) };
}

/** @returns {{idle: number, total: number}} */
function cpuTimes() {
  return os.cpus().reduce(
    (totals, cpu) => ({
      idle: totals.idle + cpu.times.idle,
      total:
        totals.total +
        Object.values(cpu.times).reduce((sum, time) => sum + time, 0),
    }),
    { idle: 0, total: 0 },
  );
}

/** @param {Array<{cpuPercent?: number | null, memoryBytes?: number | null, usedMemoryBytes?: number | null}>} samples @returns {ResourcePeak} */
/** @param {Array<{cpuPercent?: number | null, memoryBytes?: number | null, usedMemoryBytes?: number | null}>} samples @returns {ResourcePeak} */
function peak(samples) {
  if (samples.length === 0) {
    return { cpuPercent: null, memoryBytes: null, usedMemoryBytes: null };
  }
  /** @param {'cpuPercent' | 'memoryBytes' | 'usedMemoryBytes'} field */
  const maximum = (field) =>
    samples.reduce(
      (highest, sample) =>
        typeof sample[field] === 'number'
          ? Math.max(highest, sample[field])
          : highest,
      0,
    );
  return {
    cpuPercent: maximum('cpuPercent'),
    memoryBytes: maximum('memoryBytes'),
    usedMemoryBytes: maximum('usedMemoryBytes'),
  };
}

/** @template {{at: string}} T @param {T[]} samples @param {number} startMs @param {number} endMs @returns {T[]} */
function samplesInWindow(samples, startMs, endMs) {
  return samples.filter((sample) => {
    const at = Date.parse(sample.at);
    return at >= startMs && at <= endMs;
  });
}

/** @param {{appContainerId: string, rate: number, routeNames: GradingRouteName[], runDuration: string}} options */
async function runJobContention({
  appContainerId,
  rate,
  routeNames,
  runDuration,
}) {
  /** @type {(timestamp: number) => void} */
  let signalLoadStarted = () => {
    throw new Error('load-start signal was not initialized');
  };
  const loadStarted = new Promise(
    (/** @type {(timestamp: number) => void} */ resolve) => {
      signalLoadStarted = resolve;
    },
  );
  const loadPromise = runK6({
    appContainerId,
    workload: 'mixed_grading',
    rate,
    routeNames,
    runDuration,
    label: `scheduled-job contention at ${rate} requests/s`,
    onLoadStarted: signalLoadStarted,
  });
  const loadStartMs = await Promise.race([
    loadStarted,
    loadPromise.then(() => {
      throw new Error('k6 completed before reporting its load start');
    }),
  ]);
  const windowStart = new Date(loadStartMs - 60 * 60 * 1000).toISOString();
  const windowEnd = new Date(loadStartMs).toISOString();
  const jobsPromise = Promise.all([
    runAppCommand(appContainerId, ['quota:reconcile']),
    runAppCommand(appContainerId, [
      'usage:report',
      '--from',
      windowStart,
      '--to',
      windowEnd,
    ]),
  ]);
  const [jobsResult, loadResult] = await Promise.allSettled([
    jobsPromise,
    loadPromise,
  ]);
  if (jobsResult.status === 'rejected') throw jobsResult.reason;
  if (loadResult.status === 'rejected') throw loadResult.reason;
  const jobs = jobsResult.value;
  const load = loadResult.value;
  /** @type {Record<GradingRouteName, number>} */
  const deadlines = {
    writing_task1: 60_000,
    writing_task2: 60_000,
    speaking_multipart: 60_000,
    speaking_json: 30_000,
  };
  const poolCounts = Object.values(load.postgresPoolWaitingPeak);
  const maxPoolWait = Math.max(0, ...poolCounts);
  const appCpuPercent = load.appContainerResourcePeak.cpuPercentOfLimit;
  const appMemoryPercent = load.appContainerResourcePeak.memoryPercentOfLimit;
  const hostCpuPercent = load.hostResourcePeak.cpuPercent;
  const hostMemoryPercent = load.hostResourcePeak.memoryPercentUsed;
  const gradingWithinDeadline = routeNames.every((name) => {
    const route = load.routes[name];
    return (
      route !== undefined &&
      route.p99Ms !== null &&
      route.p99Ms <= deadlines[name] &&
      route.errorCount === 0
    );
  });
  const thresholdResults = {
    offeredLoadFullyDelivered: hasCompleteLoadDelivery(load),
    gradingP99WithinDeadline: gradingWithinDeadline,
    appCpuBelow80PercentOfLimit:
      typeof appCpuPercent === 'number' && appCpuPercent <= 80,
    appMemoryBelow80PercentOfLimit:
      typeof appMemoryPercent === 'number' && appMemoryPercent <= 80,
    postgresPoolWaitingClientsZero: poolCounts.length > 0 && maxPoolWait === 0,
    hostCpuBelow80Percent:
      typeof hostCpuPercent === 'number' && hostCpuPercent <= 80,
    hostMemoryBelow80Percent:
      typeof hostMemoryPercent === 'number' && hostMemoryPercent <= 80,
    scheduledJobsFinishedDuringLoad: contentionJobsFitLoadWindow(
      jobs,
      jobContentionDurationMs - jobContentionMarginMs,
    ),
    scheduledJobsSucceeded: jobs.every((job) => job.exitCode === 0),
  };
  return {
    jobs: jobs.map((job, index) => ({
      name: index === 0 ? 'quota:reconcile' : 'usage:report',
      exitCode: job.exitCode,
      outputTail: lastLines(job.stderr || job.stdout, 4),
      durationMs: job.durationMs,
    })),
    thresholds: {
      limits: {
        gradingP99Ms: deadlines,
        appCpuPercentOfLimit: 80,
        appMemoryPercentOfLimit: 80,
        postgresPoolWaitingClients: 0,
        hostCpuPercent: 80,
        hostMemoryPercentUsed: 80,
        scheduledJobMaxDurationMs:
          jobContentionDurationMs - jobContentionMarginMs,
      },
      observed: {
        appCpuPercentOfLimit: appCpuPercent,
        appMemoryPercentOfLimit: appMemoryPercent,
        postgresPoolWaitingClients: maxPoolWait,
        hostCpuPercent,
        hostMemoryPercentUsed: hostMemoryPercent,
      },
      checks: thresholdResults,
      allPassed: Object.values(thresholdResults).every(Boolean),
      deferPolicyRequired: !Object.values(thresholdResults).every(Boolean),
    },
    hostWideLockDefersCompetingJobs:
      'validated by scripts/ops/host-jobs/host-scheduled-job.spec.sh',
    load,
  };
}

/** @param {string} containerId @param {string[]} args @returns {Promise<AppCommandResult>} */
async function runAppCommand(containerId, args) {
  const start = Date.now();
  const result = await runProcess(
    'docker',
    [
      'exec',
      containerId,
      'node',
      '/benchmark/start-app.mjs',
      'scripts/cli/cli.mjs',
      ...args,
    ],
    { env: benchmarkEnvironment, allowNonZeroExit: true },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - start,
  };
}
