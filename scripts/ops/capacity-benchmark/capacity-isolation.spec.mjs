import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { summarizeRuntimeSamples } from './probes/runtime-pressure-probe.mjs';
import {
  LONG_REQUEST_MARKER,
  assertControlAccepted,
  calibrateTolerance,
  heldConcurrency,
  isLongRequest,
  isolationArms,
  isolationPhaseAt,
  isolationStagePlan,
  judgeVictim,
  organizationActivity,
  pressureCandidate,
  refusalCodeOf,
  sumMetricsByName,
  victimRoutes,
} from './support/capacity-isolation-utils.mjs';

/** @param {number | null} p95Ms @param {number} [accepted] @param {number} [requests] */
function victim(p95Ms, accepted = 120, requests = 120) {
  return Object.fromEntries(
    victimRoutes.map((route) => [
      route,
      {
        requests,
        accepted,
        p50Ms: p95Ms,
        p95Ms,
        p99Ms: p95Ms,
        goodputRps: 1,
      },
    ]),
  );
}
const controls = [victim(2000), victim(2020), victim(2010)];
const tolerance = {
  calibratedFrom: 'run',
  workload: 'workload',
  p95Ratio: 1.05,
  minimumAcceptedShare: 0.99,
};
/** @param {ReturnType<typeof judgeVictim>} verdicts */
const only = (verdicts) => [...new Set(verdicts.map((item) => item.verdict))];

await test('judges a victim by both its p95 ratio and its accepted share', () => {
  assert.deepEqual(only(judgeVictim(victim(2100), controls, tolerance, 100)), [
    'isolated',
  ]);
  assert.deepEqual(only(judgeVictim(victim(2200), controls, tolerance, 100)), [
    'breached',
  ]);
  // Refusing the victim leaves its accepted p95 untouched and still breaches.
  assert.deepEqual(
    only(judgeVictim(victim(2000, 60), controls, tolerance, 100)),
    ['breached'],
  );
  assert.deepEqual(
    only(judgeVictim(victim(null, 0), controls, tolerance, 100)),
    ['breached'],
  );
});

await test('gives no verdict without a tolerance or enough samples', () => {
  assert.deepEqual(only(judgeVictim(victim(9000), controls, undefined, 100)), [
    'uncalibrated',
  ]);
  assert.deepEqual(
    only(judgeVictim(victim(2000, 99, 99), controls, tolerance, 100)),
    ['inconclusive'],
  );
  assert.deepEqual(
    only(judgeVictim(victim(2000), controls.slice(1, 2), tolerance, 100)),
    ['inconclusive'],
  );
});

await test('calibrates only from complete controls, each within its own run', () => {
  // The second VM is uniformly slower: that is not control noise.
  assert.deepEqual(
    calibrateTolerance(
      [controls, [victim(3000), victim(3000), victim(3270, 118)]],
      100,
    ),
    { p95Ratio: 1.1, minimumAcceptedShare: 0.983 },
  );
  assert.deepEqual(calibrateTolerance([controls], 100), {
    p95Ratio: 1.05,
    minimumAcceptedShare: 1,
  });
  assert.equal(calibrateTolerance([], 100), undefined);
  assert.equal(calibrateTolerance([[victim(2000)]], 100), undefined);
  assert.equal(
    calibrateTolerance([[victim(2000), victim(2000, 50, 50)]], 100),
    undefined,
  );
});

await test('spreads controls across the run and keeps every arm once', () => {
  const plan = isolationStagePlan(
    /** @type {import('./support/capacity-isolation-utils.mjs').IsolationArm[]} */ (
      Object.keys(isolationArms)
    ),
    3,
  );
  assert.equal(plan[0], 'control');
  assert.equal(plan.at(-1), 'control');
  assert.equal(plan.filter((arm) => arm === 'control').length, 3);
  assert.deepEqual(
    plan.filter((arm) => arm !== 'control'),
    Object.keys(isolationArms).filter((arm) => arm !== 'control'),
  );
  assert.throws(() => isolationStagePlan(['jwks_max'], 1));
});

await test('names a pressure threshold only when the signal separates the break', () => {
  assert.deepEqual(
    pressureCandidate([
      { p95: 20, max: 35, breached: false },
      { p95: 25, max: 30, breached: false },
      { p95: 90, max: 200, breached: true },
    ]),
    { highestIsolated: 35, lowestBreached: 90, separates: true },
  );
  // One healthy sample above it would refuse healthy traffic.
  assert.equal(
    pressureCandidate([
      { p95: 25, max: 60, breached: false },
      { p95: 40, max: 70, breached: true },
    ]).separates,
    false,
  );
  assert.equal(
    pressureCandidate([{ p95: 30, max: 40, breached: false }]).separates,
    false,
  );
});

await test('measures held concurrency only inside the window', () => {
  assert.deepEqual(
    heldConcurrency(
      [
        { startMs: -500, endMs: 500 },
        { startMs: 500, endMs: 1500 },
        { startMs: 250, endMs: 750 },
        { startMs: 2000, endMs: 3000 },
      ],
      0,
      1000,
    ),
    { mean: 1.5, peak: 2 },
  );
});

await test('attributes completions by API key, including keys refused before admission', () => {
  const line = (/** @type {Record<string, unknown>} */ fields) =>
    JSON.stringify({ event: 'request_completed', total_ms: 100, ...fields });
  const activity = organizationActivity(
    [
      line({ time: 1500, api_key_id: 'a', http_status: 200 }),
      line({
        time: 1600,
        api_key_id: 'b',
        http_status: 401,
        error_code: 'UNAUTHORIZED',
      }),
      line({ time: 1700, api_key_id: 'unknown', http_status: 200 }),
      line({ time: 5000, api_key_id: 'a', http_status: 200 }),
      'request_completed but not JSON',
    ].join('\n'),
    { a: 'victim', b: 'offender' },
    1000,
    2000,
  );
  assert.equal(activity.victim.responses, 1);
  assert.equal(activity.victim.accepted, 1);
  assert.deepEqual(activity.offender.refusalsByCode, {
    '401 UNAUTHORIZED': 1,
  });
  assert.equal(activity.victim.heldConcurrency.mean, 0.1);
});

await test('separates phases, gives each alternating route both latencies, and sums labels', () => {
  const phases = { warmup: 20, contention: 120 };
  assert.equal(isolationPhaseAt(19.9, phases), 'warmup');
  assert.equal(isolationPhaseAt(20, phases), 'contention');
  assert.equal(isolationPhaseAt(140, phases), 'recovery');
  const routes = [0, 1, 2, 3].map((iteration) => [
    iteration % 2,
    isLongRequest('short_and_long', iteration),
  ]);
  assert.deepEqual(routes, [
    [0, false],
    [1, false],
    [0, true],
    [1, true],
  ]);
  assert.deepEqual(
    sumMetricsByName('# HELP x y\nx{pool="a b"} 2\nx{pool="c"} 3\ny 1e-3\n'),
    { x: 5, y: 0.001 },
  );
});

await test('the stub recognizes the marker k6 sends', () => {
  const stub = readFileSync(
    new URL('./support/capacity-benchmark-support.mjs', import.meta.url),
    'utf8',
  );
  assert.ok(stub.includes(`LONG_REQUEST_MARKER = '${LONG_REQUEST_MARKER}'`));
});

await test('names the refusal a caller saw, and stops on a broken control', () => {
  const overloaded = '{"error":{"code":"SERVICE_OVERLOADED"}}';
  assert.equal(refusalCodeOf(503, overloaded), 'SERVICE_OVERLOADED');
  assert.equal(refusalCodeOf(500, '{"error":{"code":"NEW_CODE"}}'), 'OTHER');
  assert.equal(refusalCodeOf(502, null), 'OTHER');
  assert.equal(refusalCodeOf(0, null), 'NO_RESPONSE');

  const accepted = {
    requests: 120,
    accepted: 1,
    p50Ms: 1,
    p95Ms: 1,
    p99Ms: 1,
    goodputRps: 1,
  };
  const victim = {
    writing_task2: accepted,
    speaking_json: accepted,
    speaking_v2_part: accepted,
  };
  assert.doesNotThrow(() => assertControlAccepted(victim, {}));
  assert.throws(
    () =>
      assertControlAccepted(
        { ...victim, speaking_json: { ...accepted, accepted: 0 } },
        { INVALID_REQUEST: 120 },
      ),
    /never accepted speaking_json: \{"INVALID_REQUEST":120\}/,
  );
});

await test('no file k6 loads uses logical assignment, which k6 0.54 cannot parse', () => {
  for (const file of [
    'k6/capacity-benchmark-k6.js',
    'k6/capacity-isolation-k6.js',
    'support/capacity-benchmark-utils.mjs',
    'support/capacity-isolation-utils.mjs',
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:\?\?|\|\||&&)=/, file);
  }
});

await test('summarizes runtime samples with nearest-rank percentiles', () => {
  const sample = {
    eventLoopMs: 20,
    heapRatio: 0.1,
    eventLoopUtilization: 0.2,
    rssBytes: 3,
    heapUsedBytes: 2,
    externalBytes: 1,
  };
  const summary = summarizeRuntimeSamples(
    [sample, { ...sample, eventLoopMs: 80 }],
    1.5,
    2,
  );
  assert.deepEqual(summary.eventLoopMs, { p50: 20, p95: 80, max: 80 });
  assert.equal(summary.cpuSeconds, 1.5);
  assert.equal(summarizeRuntimeSamples([], 0, 0).heapRatio.max, null);
});
