import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import test from 'node:test';

import {
  parseArgon2QueueMetrics,
  parseDownstreamQueued,
  percentile,
  summarizeProbeSamples,
} from './probes/argon2-contention-probe.mjs';
import { runProcess } from './runner/capacity-benchmark-process.mjs';
import {
  adaptiveConcurrencyChecks,
  appMetricsAreQuiet,
  appendStreamingMarkerChunk,
  authAndGradingWorkload,
  calibrationArm,
  contentionJobsFitLoadWindow,
  firstGoodputBaselineSecond,
  goodputCountsBySecond,
  gradedPathSampleAdequacy,
  hasCompleteLoadDelivery,
  hasMinimumRouteSamples,
  hasOneUserPerVu,
  hasOrganizationStarvation,
  highestPassingRate,
  jsonAfterPrefix,
  k6ProcessTimeoutMs,
  metricValue,
  minimumGradingHoldSeconds,
  overloadRate,
  parseDockerImageIdentity,
  parseDockerStats,
  parseProcessPressureCpuHistogramSample,
  pressureCpuHistogramThresholds,
  probeFailed,
  readinessFailureCause,
  summarizeGradedPathTimings,
  summarizeProcessPressureCpuHistogram,
  summarizeRepetitions,
  taggedMetricValues,
  task1PayloadFromFixture,
} from './support/capacity-benchmark-utils.mjs';

await test('adaptive concurrency passes when the limiter refused and the queue stayed bounded', () => {
  assert.deepEqual(
    adaptiveConcurrencyChecks(
      [
        {
          routes: { writing_task1: { count: 10 } },
          downstreamQueuedPeak: { allOrigins: 12 },
          downstreamRefusedTotal: { allOrigins: 3 },
        },
      ],
      256,
    ),
    { queueBounded: true, limiterEngaged: true, allPassed: true },
  );
});

await test('adaptive concurrency fails when the downstream queue outgrew the offered concurrency', () => {
  assert.deepEqual(
    adaptiveConcurrencyChecks(
      [
        {
          routes: { writing_task1: { count: 10 } },
          downstreamQueuedPeak: { allOrigins: 300 },
          downstreamRefusedTotal: { allOrigins: 40 },
        },
      ],
      256,
    ),
    { queueBounded: false, limiterEngaged: true, allPassed: false },
  );
});

await test('adaptive concurrency fails when no grading run saw a refusal', () => {
  assert.deepEqual(
    adaptiveConcurrencyChecks(
      [
        {
          routes: { writing_task1: { count: 10 } },
          downstreamQueuedPeak: { allOrigins: 0 },
          downstreamRefusedTotal: {},
        },
        {
          routes: { login: { count: 10 } },
          downstreamQueuedPeak: { allOrigins: 5000 },
          downstreamRefusedTotal: { allOrigins: 9 },
        },
      ],
      256,
    ),
    { queueBounded: true, limiterEngaged: false, allPassed: false },
  );
});

/** @typedef {{min: number | null, median: number | null, max: number | null}} Spread */
/** @typedef {{samples: Array<{errorCount: number}>, acceptedP99Ms: Spread | null, goodputRps: Spread | null, overloadChangePercent: Spread | null, timeToBaselineSeconds: Spread | null, p50Ms: Spread | null, p95Ms: Spread | null, p99Ms: Spread, sampleVerdict: string}} RouteSummary */
/** @typedef {{completionP99Ms: Spread, samples: Array<{status: string, count: number}>}} PathSummary */
/** @typedef {{p95Ms: Spread | null, samples: Array<{failures: number, missedSamples: number}>}} ProbeSummary */
/** @typedef {NonNullable<ReturnType<typeof import('./support/capacity-benchmark-utils.mjs').summarizeRepetitions>>} RepetitionSummary */
/** @typedef {RepetitionSummary['stages'][number]} StageSummary */

await test('reads Argon2 queue counters from Prometheus exposition', () => {
  assert.deepEqual(
    parseArgon2QueueMetrics(
      '# HELP aihub_argon2_queue_waits_total queue waits\n' +
        'aihub_argon2_queue_waits_total 7\n' +
        'aihub_argon2_queue_refusals_total 2\n',
    ),
    { waits: 7, refusals: 2 },
  );
  assert.deepEqual(parseArgon2QueueMetrics(''), { waits: 0, refusals: 0 });
});

await test('sums queued requests across every downstream pool origin', () => {
  assert.equal(
    parseDownstreamQueued(
      '# HELP aihub_downstream_pool_queued queued\n' +
        'aihub_downstream_pool_queued{origin="http://writing:8080"} 7\n' +
        'aihub_downstream_pool_queued{origin="http://speaking:8081"} 3\n' +
        'aihub_downstream_pool_queued_other 99\n',
    ),
    10,
  );
  assert.equal(parseDownstreamQueued(''), 0);
});

await test('requires pressure metrics and allows an absent queue series', () => {
  assert.equal(appMetricsAreQuiet([], []), false);
  assert.equal(appMetricsAreQuiet([0, 0], []), true);
  assert.equal(appMetricsAreQuiet([0, 0], [0, 0]), true);
  assert.equal(appMetricsAreQuiet([1], []), false);
  assert.equal(appMetricsAreQuiet([], [1]), false);
});

await test('reports nearest-rank p95 for in-process contention probes', () => {
  assert.equal(percentile([7, 1, 5, 3], 0.5), 3);
  assert.deepEqual(
    summarizeProbeSamples({
      dnsLookupMs: [1, 2, 3, 4],
      jwtVerifyMs: [5, 6, 7, 8],
      failures: 1,
      processRssPeakBytes: 4096,
    }),
    {
      dnsLookupSampleCount: 4,
      dnsLookupP95Ms: 4,
      jwtVerifySampleCount: 4,
      jwtVerifyP95Ms: 8,
      probeFailures: 1,
      processRssPeakBytes: 4096,
    },
  );
});

await test('chooses the highest offered rate meeting the deadline without errors', () => {
  const runs = [
    {
      offeredRateRps: 8,
      holdDuration: '10s',
      completedRequests: 80,
      droppedIterations: 0,
      routes: { writing_task1: { count: 80, p99Ms: 900, errorCount: 0 } },
    },
    {
      offeredRateRps: 16,
      holdDuration: '10s',
      completedRequests: 160,
      droppedIterations: 0,
      routes: { writing_task1: { count: 160, p99Ms: 60_000, errorCount: 0 } },
    },
    {
      offeredRateRps: 32,
      holdDuration: '10s',
      completedRequests: 320,
      droppedIterations: 0,
      routes: { writing_task1: { count: 320, p99Ms: 1200, errorCount: 1 } },
    },
    {
      offeredRateRps: 24,
      holdDuration: '10s',
      completedRequests: 239,
      droppedIterations: 0,
      routes: { writing_task1: { count: 239, p99Ms: 900, errorCount: 0 } },
    },
    {
      offeredRateRps: 40,
      holdDuration: '10s',
      completedRequests: 400,
      droppedIterations: 1,
      routes: { writing_task1: { count: 400, p99Ms: 900, errorCount: 0 } },
    },
  ];

  assert.equal(highestPassingRate(runs, ['writing_task1'], 60_000), 40);
  assert.equal(
    highestPassingRate(runs.slice(1, 4), ['writing_task1'], 59_000),
    0,
  );
  assert.equal(hasCompleteLoadDelivery(runs[0]), true);
  assert.equal(hasCompleteLoadDelivery(runs[3]), false);
  assert.equal(hasCompleteLoadDelivery(runs[4]), true);
  assert.equal(
    hasCompleteLoadDelivery({ ...runs[0], holdDuration: '10 seconds' }),
    false,
  );
});

await test('requires enough completed route samples before a stage can pass', () => {
  const stage = {
    offeredRateRps: 32,
    holdDuration: '32s',
    completedRequests: 1024,
    droppedIterations: 0,
    routes: {
      writing_task1: { count: 1024, p99Ms: 900, errorCount: 0 },
    },
  };

  assert.equal(hasMinimumRouteSamples(stage, ['writing_task1'], 1000), true);
  assert.equal(
    hasMinimumRouteSamples({ routes: {} }, ['writing_task1'], 1000),
    false,
  );
  assert.equal(
    hasMinimumRouteSamples(
      { ...stage, routes: { writing_task1: { count: 999 } } },
      ['writing_task1'],
      1000,
    ),
    false,
  );
  assert.equal(
    highestPassingRate([stage], ['writing_task1'], 60_000, 1000),
    32,
  );
  assert.equal(
    highestPassingRate(
      [
        {
          ...stage,
          routes: { writing_task1: { count: 999, p99Ms: 900, errorCount: 0 } },
        },
      ],
      ['writing_task1'],
      60_000,
      1000,
    ),
    0,
  );
});

await test('summarizes admission and completion by the bounded identity and retry path', () => {
  assert.deepEqual(
    summarizeGradedPathTimings({
      'declared_id:keyed_writing': {
        admissionMs: [4, 1, 3, 2],
        completionMs: [40, 10, 30, 20],
      },
    }),
    {
      'declared_id:keyed_writing': {
        admissionMs: { count: 4, p50: 2, p95: 4, p99: 4 },
        completionMs: { count: 4, p50: 20, p95: 40, p99: 40 },
      },
    },
  );
});

await test('marks every missing graded identity and retry path inconclusive', () => {
  const adequacy = gradedPathSampleAdequacy(
    'writing_task1',
    {
      'declared_id:keyed_writing': {
        admissionMs: { count: 1000 },
        completionMs: { count: 1000 },
      },
    },
    1000,
  );

  assert.deepEqual(adequacy, {
    'declared_id:keyed_writing': { count: 1000, status: 'sufficient' },
    'declared_id:none': { count: 0, status: 'inconclusive' },
    'signed_assertion:keyed_writing': { count: 0, status: 'inconclusive' },
    'signed_assertion:none': { count: 0, status: 'inconclusive' },
  });
});

await test('holds grading stages long enough to reach the route sample minimum', () => {
  assert.equal(minimumGradingHoldSeconds('writing_task1', 32, 1000, 15), 32);
  assert.equal(minimumGradingHoldSeconds('mixed_grading', 32, 1000, 15), 125);
  assert.equal(
    minimumGradingHoldSeconds('auth_and_grading', 32, 1000, 15),
    167,
  );
  assert.equal(minimumGradingHoldSeconds('login', 32, 1000, 15), 15);
});

await test('summarizes p99 spread and marks missing or under-sampled repetitions inconclusive', () => {
  /** @type {(repetition: number, p99Ms: number, status: 'sufficient' | 'inconclusive') => import('./support/capacity-benchmark-utils.mjs').BenchmarkReport} */
  const report = (repetition, p99Ms, status) => ({
    benchmark: {
      repetition,
      runtimeCommit: 'commit-a',
      runnerDescription: 'test runner',
      host: { logicalCpuCount: 4 },
      redis: { configuredRoundTripLatencyMs: 60 },
      downstreamStub: { latencyMs: 2000, errorRate: 0 },
      configuration: {
        stageRatesRps: [32, 64],
        minimumGradingSamples: 1000,
      },
    },
    runs: [
      {
        label: 'mixed_grading at 32 offered requests/s',
        workload: 'mixed_grading',
        offeredRateRps: 32,
        holdDuration: '100s',
        completedRequests: 3200,
        isOverload: false,
        isRecovery: false,
        probes: {
          health: {
            count: 100,
            failures: 1,
            missedSamples: 0,
            latencyMs: { p50: 1, p95: p99Ms + 1, p99: p99Ms + 2 },
          },
          readiness: {
            count: 100,
            failures: 0,
            missedSamples: 0,
            latencyMs: { p50: 2, p95: p99Ms + 2, p99: p99Ms + 3 },
          },
        },
        routes: {
          writing_task1: {
            count: status === 'sufficient' ? 1000 : 999,
            p50Ms: 10,
            p95Ms: 15,
            p99Ms,
            timingsByPath: {
              'declared_id:keyed_writing': {
                admissionMs: { p50: 5, p99: 9 },
                completionMs: { p50: 20, p99: 30 },
              },
            },
            acceptedLatencyMs: { p50: 9, p95: 14, p99: p99Ms - 1 },
            errorCount: repetition,
            goodput: {
              count: 1000,
              requestsPerSecond: p99Ms,
              deadlineMs: 60_000,
            },
          },
        },
        sampleAdequacy: {
          routes: { writing_task1: { status } },
          paths: {
            writing_task1: Object.fromEntries(
              [
                'declared_id:keyed_writing',
                'declared_id:none',
                'signed_assertion:keyed_writing',
                'signed_assertion:none',
              ].map((path) => [
                path,
                {
                  count: status === 'sufficient' ? 1000 : 999,
                  status,
                },
              ]),
            ),
          },
        },
      },
    ],
  });
  const summary = /** @type {RepetitionSummary} */ (
    summarizeRepetitions(
      [report(2, 20, 'sufficient'), report(1, 10, 'sufficient')],
      2,
    )
  );

  assert.ok(summary.stages[0].routes.writing_task1.p99Ms);
  assert.equal(summary.stages[0].routes.writing_task1.p99Ms.min, 10);
  assert.equal(summary.stages[0].routes.writing_task1.p99Ms.median, 15);
  assert.equal(summary.stages[0].routes.writing_task1.p99Ms.max, 20);
  assert.deepEqual(summary.stages[0].routes.writing_task1.acceptedP99Ms, {
    min: 9,
    median: 14,
    max: 19,
  });
  assert.deepEqual(summary.stages[0].routes.writing_task1.goodputRps, {
    min: 10,
    median: 15,
    max: 20,
  });
  assert.deepEqual(summary.stages[0].probes.health.p95Ms, {
    min: 11,
    median: 16,
    max: 21,
  });
  assert.equal(summary.stages[0].probes.health.samples[0].failures, 1);
  assert.deepEqual(
    summary.stages[0].routes.writing_task1.samples.map(
      ({ errorCount }) => errorCount,
    ),
    [1, 2],
  );
  assert.equal(summary.stages[0].verdict, 'sufficient');
  assert.ok(
    summary.stages[0].paths.writing_task1['declared_id:keyed_writing']
      .completionP99Ms,
  );
  assert.equal(
    summary.stages[0].paths.writing_task1['declared_id:keyed_writing']
      .completionP99Ms.median,
    30,
  );
  assert.equal(
    summarizeRepetitions(
      [report(1, 10, 'sufficient'), report(2, 20, 'inconclusive')],
      2,
    ).stages[0].verdict,
    'inconclusive',
  );
  assert.throws(() => summarizeRepetitions([report(1, 10, 'sufficient')], 2));

  /** @param {number} repetition @param {number} totalMemoryBytes */
  const onSeparateVm = (repetition, totalMemoryBytes) => {
    const result = report(repetition, 10, 'sufficient');
    return {
      ...result,
      benchmark: {
        ...result.benchmark,
        host: { ...result.benchmark.host, totalMemoryBytes },
      },
    };
  };
  const gib = 1024 ** 3;
  summarizeRepetitions(
    [onSeparateVm(1, 16 * gib), onSeparateVm(2, 16 * gib - 3 * 1024 ** 2)],
    2,
  );
  assert.throws(() =>
    summarizeRepetitions(
      [onSeparateVm(1, 16 * gib), onSeparateVm(2, 8 * gib)],
      2,
    ),
  );

  const missingSignedPath = report(1, 10, 'sufficient');
  /** @type {{sampleAdequacy: {paths: Record<string, Record<string, unknown>>}}} */
  const missingPaths = /** @type {never} */ (missingSignedPath.runs[0]);
  delete missingPaths.sampleAdequacy.paths.writing_task1[
    'signed_assertion:keyed_writing'
  ];
  const missingPathSummary = /** @type {RepetitionSummary} */ (
    summarizeRepetitions([missingSignedPath, report(2, 20, 'sufficient')], 2)
  );
  assert.equal(missingPathSummary.stages[0].verdict, 'inconclusive');
  assert.equal(
    missingPathSummary.stages[0].paths.writing_task1[
      'signed_assertion:keyed_writing'
    ].samples[0].status,
    'inconclusive',
  );

  /** @type {import('./support/capacity-benchmark-utils.mjs').BenchmarkReport} */
  const measured = report(1, 10, 'sufficient');
  const [baseline] = measured.runs;
  assert.notEqual(baseline, undefined);
  const overload = structuredClone(baseline);
  overload.label = 'mixed_grading overload at 48 offered requests/s';
  overload.offeredRateRps = 48;
  overload.isOverload = true;
  assert.ok(overload.routes.writing_task1.goodput);
  overload.routes.writing_task1.goodput.requestsPerSecond = 4;
  const recovery = structuredClone(baseline);
  recovery.label = 'post-overload recovery at 32 requests/s';
  recovery.isRecovery = true;
  recovery.routes.writing_task1.goodputBySecond = [0, 7, 10, 11];
  measured.runs.push(overload, recovery);
  const recoverySummary = /** @type {RepetitionSummary} */ (
    summarizeRepetitions([measured], 1)
  );
  const overloadSummary = recoverySummary.stages.find(
    (stage) => stage.label === overload.label,
  );
  const recoveryStageSummary = recoverySummary.stages.find(
    (stage) => stage.label === recovery.label,
  );
  assert.ok(overloadSummary);
  assert.ok(recoveryStageSummary);
  assert.ok(overloadSummary.routes.writing_task1.overloadChangePercent);
  assert.ok(recoveryStageSummary.routes.writing_task1.timeToBaselineSeconds);
  assert.equal(
    overloadSummary.routes.writing_task1.overloadChangePercent.median,
    -60,
  );
  assert.equal(
    recoveryStageSummary.routes.writing_task1.timeToBaselineSeconds.median,
    3,
  );

  const fairness = report(1, 100, 'sufficient');
  fairness.runs[0].organizations = [
    {
      organizationId: 'org_ok',
      route: 'writing_task1',
      count: 100,
      errorCount: 0,
      p99Ms: 120,
    },
    {
      organizationId: 'org_starved',
      route: 'writing_task1',
      count: 100,
      errorCount: 0,
      p99Ms: 130,
    },
    {
      organizationId: 'org_no_accepted_samples',
      route: 'writing_task1',
      count: 5,
      errorCount: 5,
      p99Ms: null,
    },
  ];
  const fairnessSummary = summarizeRepetitions([fairness], 1);
  assert.deepEqual(
    fairnessSummary.stages[0].organizations.map(
      ({ organizationId, verdict, routeRatios }) => ({
        organizationId,
        verdict,
        ratio: routeRatios[0].ratio,
      }),
    ),
    [
      { organizationId: 'org_ok', verdict: 'sufficient', ratio: 1.2 },
      { organizationId: 'org_starved', verdict: 'starved', ratio: 1.3 },
      {
        organizationId: 'org_no_accepted_samples',
        verdict: 'inconclusive',
        ratio: null,
      },
    ],
  );
  assert.equal(hasOrganizationStarvation(fairnessSummary), true);
  assert.equal(
    hasOrganizationStarvation(
      summarizeRepetitions([report(1, 100, 'sufficient')], 1),
    ),
    false,
  );
});

await test('summarizes per-second goodput samples and first baseline crossing', () => {
  assert.deepEqual(
    goodputCountsBySecond(
      {
        'benchmark_goodput_by_second{route:writing_task1,second:0}': {
          values: { count: 1 },
        },
        'benchmark_goodput_by_second{route:writing_task1,second:2}': {
          values: { count: 3 },
        },
        'benchmark_goodput_by_second{route:speaking_json,second:1}': {
          values: { count: 8 },
        },
      },
      'writing_task1',
      3,
    ),
    [1, 0, 3],
  );
  assert.equal(firstGoodputBaselineSecond(1, [0, 1, 3]), 2);
  assert.equal(firstGoodputBaselineSecond(2, [0, 1, 0]), null);
  assert.equal(firstGoodputBaselineSecond(0, [0, 1, 3]), null);
  assert.throws(() => goodputCountsBySecond({}, 'writing_task1', 0));
});

await test('places the controlled overload stage above the highest passing stage', () => {
  assert.equal(overloadRate([4, 8, 16, 32], 16), 32);
  assert.equal(overloadRate([4, 8, 16, 32], 32), 48);
  assert.equal(overloadRate([4, 8, 16, 32], 0), 48);
});

await test('keeps one credential for every possible k6 VU', () => {
  assert.equal(hasOneUserPerVu(513, 513), true);
  assert.equal(hasOneUserPerVu(513, 512), false);
  assert.equal(hasOneUserPerVu(0, 512), false);
});

await test('requires both scheduled jobs to finish within the active load window', () => {
  assert.equal(
    contentionJobsFitLoadWindow(
      [{ durationMs: 20_000 }, { durationMs: 27_000 }],
      27_000,
    ),
    true,
  );
  assert.equal(
    contentionJobsFitLoadWindow(
      [{ durationMs: 20_000 }, { durationMs: 27_001 }],
      27_000,
    ),
    false,
  );
});

await test('detects a load-start marker split across stdout chunks', () => {
  const marker = 'BENCHMARK_LOAD_STARTED';
  const first = appendStreamingMarkerChunk(
    '',
    'prefix BENCHMARK_LOAD_',
    marker,
  );
  const second = appendStreamingMarkerChunk(
    first.tail,
    'STARTED suffix',
    marker,
  );

  assert.equal(first.found, false);
  assert.equal(second.found, true);
});

await test('maps the Task 1 provider fixture to the public API request shape', () => {
  const fixture =
    /** @type {{question: string, topic: string, essay: string, url: string}} */ (
      JSON.parse(
        readFileSync(
          new URL(
            '../../../test/fixtures/ai-writing/grade-task1.request.json',
            import.meta.url,
          ),
          'utf8',
        ),
      )
    );

  assert.deepEqual(task1PayloadFromFixture(fixture), {
    question: fixture.question,
    chart_type: fixture.topic,
    essay: fixture.essay,
    image_url: fixture.url,
  });
});

await test('interleaves auth and grading routes across four-request blocks', () => {
  const authRoutes = new Set(['login', 'refresh', 'web_session_exchange']);
  /** @type {Record<string, number>} */
  const counts = {};
  for (const route of authAndGradingWorkload) {
    counts[route] = (counts[route] ?? 0) + 1;
  }

  assert.deepEqual(counts, {
    writing_task1: 3,
    writing_task2: 3,
    speaking_multipart: 3,
    login: 2,
    speaking_json: 3,
    refresh: 1,
    web_session_exchange: 1,
  });
  for (let index = 0; index < authAndGradingWorkload.length; index += 4) {
    assert.equal(
      authAndGradingWorkload
        .slice(index, index + 4)
        .filter((route) => authRoutes.has(route)).length,
      1,
    );
  }
});

await test('reads tagged k6 metrics and Docker resource samples', () => {
  const metrics = {
    resident: { values: { min: 10, max: 42 } },
    'pool_waiting{pool:auth}': { values: { max: 2 } },
    'pool_waiting{pool:runtime}': { values: { max: 1 } },
  };

  assert.equal(metricValue(metrics, 'resident'), 42);
  assert.equal(
    metricValue(
      { route_count: { values: { count: 13 } } },
      'route_count',
      'count',
    ),
    13,
  );
  assert.deepEqual(taggedMetricValues(metrics, 'pool_waiting'), [
    { labels: { pool: 'auth' }, values: { max: 2 } },
    { labels: { pool: 'runtime' }, values: { max: 1 } },
  ]);
  assert.deepEqual(
    taggedMetricValues(
      { 'pool_waiting{pool:auth}': undefined },
      'pool_waiting',
    ),
    [{ labels: { pool: 'auth' }, values: {} }],
  );
  assert.deepEqual(
    parseDockerStats('{"CPUPerc":"150.25%","MemUsage":"384MiB / 768MiB"}'),
    { cpuPercent: 150.25, memoryBytes: 402653184 },
  );
  assert.deepEqual(
    parseDockerStats('[2J[H{"CPUPerc":"12.5%","MemUsage":"1GiB / 768MiB"}[K'),
    { cpuPercent: 12.5, memoryBytes: 1073741824 },
  );
  assert.throws(() => parseDockerStats('{"CPUPerc":"12.5%","MemUsage":42}'));
  assert.deepEqual(
    parseProcessPressureCpuHistogramSample(
      'aihub_process_pressure_event_loop_cpu_cores_bucket{le="0.025"} 4',
    ),
    { part: 'bucket', le: '0.025', value: 4 },
  );
  assert.deepEqual(
    pressureCpuHistogramThresholds()[
      'benchmark_process_pressure_event_loop_cpu_cores_bucket{le:+Inf}'
    ],
    ['value>=0'],
  );
  assert.deepEqual(
    summarizeProcessPressureCpuHistogram({
      benchmark_process_pressure_event_loop_cpu_cores_count: {
        values: { max: 4 },
      },
      benchmark_process_pressure_event_loop_cpu_cores_sum: {
        values: { max: 0.042 },
      },
      'benchmark_process_pressure_event_loop_cpu_cores_bucket{le:0.025}': {
        values: { max: 3 },
      },
      'benchmark_process_pressure_event_loop_cpu_cores_bucket{le:+Inf}': {
        values: { max: 4 },
      },
    }),
    { count: 4, sum: 0.042, buckets: { 0.025: 3, '+Inf': 4 } },
  );
  assert.deepEqual(
    parseDockerImageIdentity(
      'postgres:16-alpine',
      'sha256:abc ["postgres@sha256:def"]',
    ),
    {
      reference: 'postgres:16-alpine',
      imageId: 'sha256:abc',
      repositoryDigests: ['postgres@sha256:def'],
    },
  );
  assert.throws(() =>
    parseDockerImageIdentity('postgres:16-alpine', 'sha256:abc [42]'),
  );
});

await test('reads JSON from plain output and escaped k6 console logs', () => {
  const output = [
    'BENCHMARK_SUMMARY_JSON {"state":{"duration":3}}',
    'time="2026-10-12T00:00:00Z" level=info msg="BENCHMARK_STUB_STATS {\\"requests\\":{},\\"errors\\":{}}" source=console',
  ].join('\n');

  assert.deepEqual(jsonAfterPrefix(output, 'BENCHMARK_SUMMARY_JSON '), {
    state: { duration: 3 },
  });
  assert.deepEqual(jsonAfterPrefix(output, 'BENCHMARK_STUB_STATS '), {
    requests: {},
    errors: {},
  });
});

await test('does not wait for detached descendants to close timed-out pipes', async (t) => {
  if (process.platform === 'win32')
    return t.skip('requires POSIX process groups');

  const startedAt = Date.now();
  await assert.rejects(
    runProcess(
      process.execPath,
      [
        '-e',
        "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { detached: true, stdio: ['ignore', 1, 2] }).unref(); setInterval(() => {}, 1000);",
      ],
      { timeout: 50, killProcessGroup: true, killSignal: 'SIGKILL' },
    ),
    /timed out after 50ms/,
  );
  assert.ok(
    Date.now() - startedAt < 750,
    'timeout must not wait for inherited pipes',
  );
});

await test('bounds k6 stage processes after their duration and graceful stop', () => {
  assert.equal(k6ProcessTimeoutMs(84), 179_000);
  assert.equal(k6ProcessTimeoutMs(667), 762_000);
});

await test('readiness reaches the loopback-only endpoint from the AIHUB network namespace', () => {
  const compose = readFileSync(
    new URL('./capacity-benchmark.compose.yml', import.meta.url),
    'utf8',
  );
  const script = readFileSync(
    new URL('./k6/capacity-benchmark-k6.js', import.meta.url),
    'utf8',
  );
  assert.match(compose, /  k6:\s+network_mode: service:aihub/);
  assert.ok(
    script.includes("recordProbe('readiness', 'http://127.0.0.1:3000/ready')"),
  );
});

await test('health and readiness accept 2xx with an empty k6 error only', () => {
  const ok = { status: 200, error_code: 0, error: '' };
  assert.equal(probeFailed(ok), false);
  assert.equal(probeFailed({ ...ok, status: 302 }), true);
  assert.equal(probeFailed({ ...ok, status: 503 }), true);
  assert.equal(probeFailed({ ...ok, error_code: 1050 }), true);
  assert.equal(probeFailed({ ...ok, error: 'timeout' }), true);
});

await test('readiness failures expose only bounded dependency or transport categories', () => {
  const cause = (/** @type {Record<string, string>} */ dependencies) =>
    readinessFailureCause(503, JSON.stringify({ dependencies }));
  assert.equal(cause({ 'runtime-postgres': 'down', redis: 'up' }), 'postgres');
  assert.equal(cause({ redis: 'down' }), 'redis');
  assert.equal(cause({ redis: 'down', 'runtime-postgres': 'down' }), 'both');
  assert.equal(cause({ private: 'down' }), 'unknown_503');
  assert.equal(cause({ 'control-plane-write-postgres': 'down' }), 'postgres');
  assert.equal(cause({ 'control-plane-read-postgres': 'down' }), 'postgres');
  for (const body of [
    'null',
    '[]',
    '{}',
    '{"dependencies":null}',
    '{"dependencies":[]}',
  ]) {
    assert.equal(readinessFailureCause(503, body), 'unknown_503');
  }
  assert.equal(readinessFailureCause(503, 'bad response'), 'unknown_503');
  assert.equal(readinessFailureCause(404, ''), 'other_http');
  assert.equal(readinessFailureCause(0, ''), 'transport');
});

await test('readiness diagnosis reaches the k6 counters and artifact without logging bodies', () => {
  const k6 = readFileSync(
    new URL('./k6/capacity-benchmark-k6.js', import.meta.url),
    'utf8',
  );
  const runner = readFileSync(
    new URL('./runner/capacity-benchmark.mjs', import.meta.url),
    'utf8',
  );
  assert.ok(
    k6.includes('readinessFailureCause(response.status, response.body)'),
  );
  assert.ok(k6.includes('readinessFailures[cause].add(1)'));
  assert.ok(runner.includes('failuresByCause: Object.fromEntries('));
  assert.ok(runner.includes('`benchmark_readiness_failure_${cause}`'));
});

await test('calibration isolates both CPU limits and a slow Writing waiter wave', () => {
  assert.deepEqual(calibrationArm(1), {
    appCpuLimit: 1.5,
    stubLatencyMs: 2000,
    workload: 'auth_and_grading',
    rate: 64,
    runDuration: '900s',
  });
  assert.deepEqual(calibrationArm(2), { ...calibrationArm(1), appCpuLimit: 1 });
  assert.deepEqual(calibrationArm(3), {
    appCpuLimit: 1.5,
    stubLatencyMs: 40_000,
    workload: 'writing_task1',
    rate: 96,
    runDuration: '120s',
  });
  assert.throws(() => calibrationArm(4), /calibration/);
});

await test('the benchmark exercises process-pressure refusals at the ADR-0280 thresholds', () => {
  const compose = readFileSync(
    new URL('./capacity-benchmark.compose.yml', import.meta.url),
    'utf8',
  );
  assert.deepEqual(compose.match(/AIHUB_PROCESS_PRESSURE_.*$/gm)?.sort(), [
    'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS: "200"',
    'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS: "120"',
  ]);
  assert.ok(compose.includes('cpus: ${BENCHMARK_APP_CPUS:-1.5}'));
});

await test('every path the Compose stack and image build name still exists', () => {
  // #2423: a folder split once left five mounts and two image exceptions
  // pointing at moved files, and nothing failed until the stack was started.
  const compose = readFileSync(
    new URL('./capacity-benchmark.compose.yml', import.meta.url),
    'utf8',
  ).replaceAll('${BENCHMARK_HARNESS_PATH:-.}', '.');
  const mounts = [...compose.matchAll(/^\s+- (\.{1,2}\/[^:\s]+):/gm)].map(
    (match) => match[1],
  );
  assert.ok(mounts.length >= 7);
  for (const mount of mounts) {
    assert.ok(existsSync(new URL(mount, import.meta.url)), mount);
  }
  const root = new URL('../../../', import.meta.url);
  const kept = readFileSync(new URL('.dockerignore', root), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('!scripts/ops/capacity-benchmark/'))
    .map((line) => line.slice(1));
  const seed =
    'scripts/ops/capacity-benchmark/runner/capacity-benchmark-seed.mjs';
  assert.ok(compose.includes(seed));
  assert.ok(
    compose.includes(
      'BENCHMARK_CPU_PROFILE_ENABLED: ${BENCHMARK_CPU_PROFILE_ENABLED:-false}',
    ),
  );
  assert.ok(compose.includes('NODE_OPTIONS: ${BENCHMARK_NODE_OPTIONS:-}'));
  assert.ok(kept.includes(seed));
  for (const file of kept) assert.ok(existsSync(new URL(file, root)), file);
});

await test('CPU profile workflow collects Node profiles from one isolated run', () => {
  const root = new URL('../../../', import.meta.url);
  const workflow = readFileSync(
    new URL('.github/workflows/capacity-benchmark.yml', root),
    'utf8',
  );
  const runner = readFileSync(
    new URL(
      'scripts/ops/capacity-benchmark/runner/capacity-benchmark.mjs',
      root,
    ),
    'utf8',
  );
  assert.match(workflow, /- cpu-profile/);
  assert.match(workflow, /--cpu-prof --cpu-prof-dir=\/tmp\/aihub-cpu-profile/);
  assert.match(runner, /dockerCompose\(\['stop', '--timeout', '30', 'aihub'\]/);
  assert.match(runner, /\.endsWith\('\.cpuprofile'\)/);
});
