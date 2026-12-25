/// <reference path="./capacity-benchmark-k6.d.ts" />

import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import {
  APPROVED_SPEAKING_AUDIO_URL,
  K6_GRACEFUL_STOP_SECONDS,
  gradingRouteDeadlinesMs,
} from '../support/capacity-benchmark-utils.mjs';
import {
  LONG_REQUEST_MARKER,
  isIsolationArm,
  isLongRequest,
  isolationArms,
  isolationPhaseAt,
  isolationPhases,
  refusalCodeOf,
  refusalCodes,
  sumMetricsByName,
  victimRoutes,
} from '../support/capacity-isolation-utils.mjs';

/** @typedef {{id: string, userId: string, apiKeys: string[], responseIds: string[]}} IsolationOrganization */
/** @typedef {{victim: IsolationOrganization, offender: IsolationOrganization, signedOffender: IsolationOrganization}} IsolationCredentials */
/** @typedef {{isolation?: IsolationCredentials, users: Array<{email: string, password: string}>}} Credentials */
/** @typedef {{forgedAssertion: string, counters: Record<string, number>}} SetupData */

const baseUrl = 'http://aihub:3000';
const stubUrl = 'http://benchmark-support:8080';
const host = 'api.benchmark.test';

/** @param {string} name @param {number} fallback */
function setting(name, fallback) {
  const value = Number(__ENV[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`invalid isolation setting ${name}`);
  }
  return value;
}

const armName = __ENV.ISOLATION_ARM ?? 'control';
if (!isIsolationArm(armName)) throw new Error(`unknown arm ${armName}`);
const arm = isolationArms[armName];
const victimRate = setting('ISOLATION_VICTIM_RATE_RPS', 3);
const warmup = setting('ISOLATION_WARMUP_SECONDS', 20);
const contention = setting('ISOLATION_CONTENTION_SECONDS', 120);
const recovery = setting('ISOLATION_RECOVERY_SECONDS', 30);
const totalSeconds = warmup + contention + recovery;

const credentials = /** @type {Credentials} */ (
  JSON.parse(open('/data/credentials.json'))
);
const organizations = credentials.isolation;
if (organizations === undefined) {
  throw new Error('the seed has no isolation Organizations');
}
const offenderOrganization =
  armName === 'jwks_max' || armName === 'assertion_abuse'
    ? organizations.signedOffender
    : organizations.offender;
const task2 = /** @type {{essay: string}} */ (
  JSON.parse(open('/fixtures/ai-writing/grade-task2.request.json'))
);
// Up to 256 KiB of identifiers: parsed once per VU, never per request.
const offenderResponseIds = JSON.stringify(
  armName === 'aggregation_max' || arm.identifiers !== undefined
    ? offenderOrganization.responseIds.slice(0, arm.identifiers)
    : [],
);
const victimResponseIds = JSON.stringify(organizations.victim.responseIds);

const requests = new Counter('isolation_requests');
const accepted = new Counter('isolation_accepted');
const goodput = new Counter('isolation_goodput');
const refusals = new Counter('isolation_refusals');
const latency = new Trend('isolation_latency', true);
const gauge = new Trend('isolation_gauge');

/** Gauges summed over their label sets, once per second. */
const gauges = {
  postgresPoolWaiting: 'aihub_postgres_pool_waiting',
  downstreamPoolQueued: 'aihub_downstream_pool_queued',
  fairQueueDepth: 'aihub_dispatch_fair_queue_depth',
  shedLevel: 'aihub_shed_level',
  asyncOldestQueuedSeconds:
    'aihub_speaking_grading_job_oldest_queued_age_seconds',
};
const counters = [
  'aihub_argon2_queue_refusals_total',
  'aihub_argon2_queue_waits_total',
  'aihub_capacity_refusals_total',
  'aihub_dispatch_fair_queue_wait_seconds_count',
  'aihub_dispatch_fair_queue_wait_seconds_sum',
  'aihub_downstream_limit_dropped_total',
  'aihub_jwks_resolver_full_total',
  'aihub_postgres_pool_shed_total',
  'aihub_shed_requests_total',
];

/** k6 summarizes a tagged series only when a threshold names it. */
function reportedSeries() {
  /** @type {Record<string, string[]>} */
  const series = {};
  /** @type {Array<[string, string[]]>} */
  const actors = [
    ['victim', victimRoutes],
    ['offender', arm.offenderRoutes],
  ];
  for (const phase of isolationPhases) {
    for (const [actor, routes] of actors) {
      for (const route of routes) {
        const tags = `{actor:${actor},route:${route},phase:${phase}}`;
        series[`isolation_requests${tags}`] = ['count>=0'];
        series[`isolation_accepted${tags}`] = ['count>=0'];
        series[`isolation_goodput${tags}`] = ['count>=0'];
        series[`isolation_latency${tags}`] = ['max>=0'];
      }
    }
    for (const [actor] of actors) {
      for (const code of refusalCodes) {
        series[
          `isolation_refusals{actor:${actor},code:${code},phase:${phase}}`
        ] = ['count>=0'];
      }
    }
    for (const name of Object.keys(gauges)) {
      series[`isolation_gauge{gauge:${name},phase:${phase}}`] = ['max>=0'];
    }
  }
  return series;
}

/** @type {Record<string, unknown>} */
const scenarios = {
  victim: {
    executor: 'constant-arrival-rate',
    rate: victimRate,
    timeUnit: '1s',
    duration: `${totalSeconds}s`,
    // Enough for every victim request to wait out a 60 s deadline.
    preAllocatedVUs: victimRate * 10,
    maxVUs: victimRate * 70,
    gracefulStop: `${K6_GRACEFUL_STOP_SECONDS}s`,
    exec: 'victim',
  },
  metrics: {
    executor: 'constant-arrival-rate',
    rate: 1,
    timeUnit: '1s',
    duration: `${totalSeconds}s`,
    preAllocatedVUs: 1,
    maxVUs: 1,
    gracefulStop: '5s',
    exec: 'scrapeMetrics',
  },
};
if (arm.offenderRateRps > 0) {
  scenarios.offender = {
    executor: 'constant-arrival-rate',
    startTime: `${warmup}s`,
    rate: arm.offenderRateRps,
    timeUnit: '1s',
    duration: `${contention}s`,
    preAllocatedVUs: 50,
    maxVUs: 250,
    gracefulStop: `${K6_GRACEFUL_STOP_SECONDS}s`,
    exec: 'offender',
  };
}

export const options = {
  summaryTrendStats: ['count', 'med', 'max', 'p(95)', 'p(99)'],
  scenarios,
  thresholds: reportedSeries(),
};

/** @returns {SetupData} */
export function setup() {
  const reset = http.post(`${stubUrl}/__stats/reset`, null, { timeout: '5s' });
  if (reset.status !== 204) throw new Error('could not reset benchmark stub');
  return {
    forgedAssertion:
      armName === 'assertion_abuse' ? forgeSignature(signedAssertion()) : '',
    counters: readCounters(),
  };
}

export function victim() {
  const iteration = exec.scenario.iterationInTest;
  const startTime = exec.scenario.startTime;
  if (iteration === 0) console.log(`ISOLATION_STARTED {"atMs":${startTime}}`);
  const phase = isolationPhaseAt((Date.now() - startTime) / 1000, {
    warmup,
    contention,
  });
  grade(
    'victim',
    victimRoutes[iteration % victimRoutes.length],
    phase,
    /** @type {IsolationCredentials} */ (organizations).victim,
    // The victim slows with the provider only while the arm applies.
    phase === 'contention' && isLongRequest(arm.victimMix, iteration),
    undefined,
  );
}

/** @param {SetupData} data */
export function offender(data) {
  const iteration = exec.scenario.iterationInTest;
  const route = arm.offenderRoutes[iteration % arm.offenderRoutes.length];
  if (route === 'login') {
    login(iteration);
    return;
  }
  /** @type {string | undefined} */
  let assertion;
  if (armName === 'jwks_max') assertion = signedAssertion();
  if (armName === 'assertion_abuse') assertion = data.forgedAssertion;
  grade(
    'offender',
    route,
    'contention',
    offenderOrganization,
    isLongRequest(arm.offenderMix, iteration),
    assertion,
  );
}

export function scrapeMetrics() {
  const phase = isolationPhaseAt(
    (Date.now() - exec.scenario.startTime) / 1000,
    { warmup, contention },
  );
  const response = http.get(`${baseUrl}/metrics`, { timeout: '5s' });
  if (response.status !== 200) return;
  const totals = sumMetricsByName(response.body);
  for (const [name, metric] of Object.entries(gauges)) {
    const value = totals[metric];
    if (value !== undefined) gauge.add(value, { gauge: name, phase });
  }
}

/** @param {SetupData} data */
export function teardown(data) {
  const after = readCounters();
  /** @type {Record<string, number>} */
  const deltas = {};
  for (const name of counters) {
    deltas[name] = (after[name] ?? 0) - (data.counters[name] ?? 0);
  }
  console.log(`ISOLATION_COUNTERS ${JSON.stringify(deltas)}`);
}

/** @param {{metrics: Record<string, unknown>}} data */
export function handleSummary(data) {
  return {
    stdout: `BENCHMARK_SUMMARY_JSON ${JSON.stringify({ metrics: data.metrics })}\n`,
  };
}

/**
 * @param {'victim' | 'offender'} actor @param {string} route
 * @param {import('../support/capacity-isolation-utils.mjs').IsolationPhase} phase
 * @param {IsolationOrganization} organization @param {boolean} long
 * @param {string | undefined} assertion
 */
function grade(actor, route, phase, organization, long, assertion) {
  const iteration = exec.scenario.iterationInTest;
  const marker = long ? ` ${LONG_REQUEST_MARKER}` : '';
  const id = `${actor}-${iteration}-${Date.now()}`;
  let path = '';
  let body = '';
  if (route === 'writing_task2') {
    path = '/v1/ielts/writing/task2/grade';
    body = JSON.stringify(
      Object.assign({}, task2, { essay: `${task2.essay}${marker}` }),
    );
  } else if (route === 'speaking_json') {
    path = '/v1/ielts/speaking/grading-json';
    body = JSON.stringify({
      audio_url: APPROVED_SPEAKING_AUDIO_URL,
      part: 1,
      question_id: 'capacity_benchmark_p1',
      prompt_text: `Describe a familiar place.${marker}`,
      test_type: 'Practice',
    });
  } else if (route === 'speaking_v2_part') {
    path = '/v2/ielts/speaking/parts/grade';
    const ids = actor === 'victim' ? victimResponseIds : offenderResponseIds;
    body = `{"part_result_id":"prt-${id}${long ? LONG_REQUEST_MARKER : ''}","part":1,"response_ids":${ids}}`;
  } else {
    throw new Error(`unknown isolation route ${route}`);
  }
  record(
    actor,
    route,
    phase,
    http.post(`${baseUrl}${path}`, body, {
      timeout: '65s',
      headers: {
        Host: host,
        'Content-Type': 'application/json',
        // Every key in turn: the allowance under test is the Organization's.
        'X-API-Key':
          organization.apiKeys[iteration % organization.apiKeys.length],
        'X-User-Identity': assertion ?? organization.userId,
        'Idempotency-Key': `isolation-${id}`,
      },
    }),
  );
}

/** @param {number} iteration */
function login(iteration) {
  const user = credentials.users[iteration % credentials.users.length];
  record(
    'offender',
    'login',
    'contention',
    http.post(
      `${baseUrl}/v1/auth/login`,
      JSON.stringify({ email: user.email, password: user.password }),
      { headers: { Host: host, 'Content-Type': 'application/json' } },
    ),
  );
}

/** @param {string} actor @param {string} route @param {string} phase @param {{status: number, body: string, timings: {duration: number}}} response */
function record(actor, route, phase, response) {
  const tags = { actor, route, phase };
  requests.add(1, tags);
  if (response.status < 200 || response.status >= 300) {
    const code = refusalCodeOf(response.status, response.body);
    refusals.add(1, { actor, code, phase });
    return;
  }
  accepted.add(1, tags);
  latency.add(response.timings.duration, tags);
  const deadlines = /** @type {Record<string, number>} */ (
    gradingRouteDeadlinesMs
  );
  if (response.timings.duration <= (deadlines[route] ?? 120_000)) {
    goodput.add(1, tags);
  }
}

/** @returns {string} */
function signedAssertion() {
  const response = http.post(`${stubUrl}/__assertion`, null, {
    timeout: '5s',
  });
  if (response.status !== 200) throw new Error('could not sign an assertion');
  return response.body;
}

/** Keeps the header, key ID, and claims, so only the signature check fails. @param {string} assertion */
function forgeSignature(assertion) {
  const at = assertion.lastIndexOf('.') + 1;
  const replacement = assertion[at] === 'A' ? 'B' : 'A';
  return `${assertion.slice(0, at)}${replacement}${assertion.slice(at + 1)}`;
}

/** @returns {Record<string, number>} */
function readCounters() {
  const response = http.get(`${baseUrl}/metrics`, { timeout: '5s' });
  if (response.status !== 200) throw new Error('could not read app metrics');
  const totals = sumMetricsByName(response.body);
  /** @type {Record<string, number>} */
  const values = {};
  for (const name of counters) values[name] = totals[name] ?? 0;
  return values;
}
