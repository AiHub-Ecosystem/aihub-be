/**
 * Pure rules for the offender/victim isolation profile (#2423, ADR-0255
 * section 11). k6 imports this file too, so it uses no Node.js module and no
 * logical assignment, which the pinned k6 cannot parse.
 */

/** The stub answers a request that carries this marker after its long latency. */
export const LONG_REQUEST_MARKER = 'BENCHMARK_LONG';

/** @typedef {'writing_task2' | 'speaking_json' | 'speaking_v2_part'} VictimRoute */
/** @typedef {'warmup' | 'contention' | 'recovery'} IsolationPhase */
/** @typedef {'short' | 'short_and_long' | 'long'} LatencyMix */
/** @typedef {'control' | 'same_operation' | 'tenant_slow' | 'provider_slow' | 'aggregation_max' | 'aggregation_16' | 'aggregation_64' | 'aggregation_256' | 'aggregation_1024' | 'aggregation_4096' | 'jwks_max' | 'assertion_abuse' | 'login_storm' | 'cpu_50' | 'cpu_30' | 'cpu_20' | 'cpu_15' | 'cpu_10' | 'heap_60' | 'heap_75' | 'heap_85'} IsolationArm */
/** @typedef {{offenderRateRps: number, offenderRoutes: string[], offenderMix: LatencyMix, victimMix: LatencyMix, squeeze?: ProcessSqueeze, identifiers?: number}} ArmWorkload */
/** @typedef {{cpus?: number, heapRatio?: number}} ProcessSqueeze */
/** @typedef {{requests: number, accepted: number, p50Ms: number | null, p95Ms: number | null, p99Ms: number | null, goodputRps: number}} RouteOutcome */
/** @typedef {Record<string, RouteOutcome>} RouteOutcomes */
/** @typedef {{calibratedFrom: string, workload: string, p95Ratio: number, minimumAcceptedShare: number}} IsolationTolerance */
/** @typedef {{route: string, verdict: 'isolated' | 'breached' | 'uncalibrated' | 'inconclusive', controlP95Ms: number | null, p95Ms: number | null, p95Ratio: number | null, acceptedShare: number | null}} RouteVerdict */

/** @type {VictimRoute[]} */
export const victimRoutes = [
  'writing_task2',
  'speaking_json',
  'speaking_v2_part',
];

/** @type {IsolationPhase[]} */
export const isolationPhases = ['warmup', 'contention', 'recovery'];

/** @param {ProcessSqueeze} squeeze @returns {ArmWorkload} */
function squeezed(squeeze) {
  return {
    offenderRateRps: 0,
    offenderRoutes: [],
    offenderMix: 'short',
    victimMix: 'short',
    squeeze,
  };
}

/** @param {number} identifiers @returns {ArmWorkload} */
function aggregating(identifiers) {
  return {
    offenderRateRps: 12,
    offenderRoutes: ['speaking_v2_part'],
    offenderMix: 'short',
    victimMix: 'short',
    identifiers,
  };
}

/** @type {Record<IsolationArm, ArmWorkload>} */
export const isolationArms = {
  control: {
    offenderRateRps: 0,
    offenderRoutes: [],
    offenderMix: 'short',
    victimMix: 'short',
  },
  // Several API keys of one Organization, held at its concurrency allowance.
  same_operation: {
    offenderRateRps: 12,
    offenderRoutes: ['writing_task2', 'speaking_json'],
    offenderMix: 'short_and_long',
    victimMix: 'short',
  },
  // The next two separate one tenant's slow work from a slow provider (#1884).
  tenant_slow: {
    offenderRateRps: 12,
    offenderRoutes: ['writing_task2', 'speaking_json'],
    offenderMix: 'long',
    victimMix: 'short',
  },
  provider_slow: {
    offenderRateRps: 12,
    offenderRoutes: ['writing_task2', 'speaking_json'],
    offenderMix: 'long',
    victimMix: 'long',
  },
  aggregation_max: {
    offenderRateRps: 12,
    offenderRoutes: ['speaking_v2_part'],
    offenderMix: 'short',
    victimMix: 'short',
  },
  jwks_max: {
    offenderRateRps: 12,
    offenderRoutes: ['writing_task2', 'speaking_json'],
    offenderMix: 'short',
    victimMix: 'short',
  },
  assertion_abuse: {
    offenderRateRps: 50,
    offenderRoutes: ['writing_task2'],
    offenderMix: 'short',
    victimMix: 'short',
  },
  // CPU and libuv are accepted unpartitioned (ADR-0255 section 6): this arm
  // measures that cost, it does not claim a bound.
  login_storm: {
    offenderRateRps: 16,
    offenderRoutes: ['login'],
    offenderMix: 'short',
    victimMix: 'short',
  },
  // No offender: the same victim traffic while the process itself runs short of
  // CPU or heap, to find the pressure at which its p95 breaks (#2424).
  cpu_50: squeezed({ cpus: 0.5 }),
  cpu_30: squeezed({ cpus: 0.3 }),
  cpu_20: squeezed({ cpus: 0.2 }),
  cpu_15: squeezed({ cpus: 0.15 }),
  cpu_10: squeezed({ cpus: 0.1 }),
  heap_60: squeezed({ heapRatio: 0.6 }),
  heap_75: squeezed({ heapRatio: 0.75 }),
  heap_85: squeezed({ heapRatio: 0.85 }),
  // `aggregation_max` with fewer identifiers per request, to choose the
  // contract's maximum (#2420).
  aggregation_16: aggregating(16),
  aggregation_64: aggregating(64),
  aggregation_256: aggregating(256),
  aggregation_1024: aggregating(1024),
  aggregation_4096: aggregating(4096),
};

/** @param {string} name @returns {name is IsolationArm} */
export function isIsolationArm(name) {
  return Object.hasOwn(isolationArms, name);
}

/** @param {number} elapsedSeconds @param {{warmup: number, contention: number}} phases @returns {IsolationPhase} */
export function isolationPhaseAt(elapsedSeconds, phases) {
  if (elapsedSeconds < phases.warmup) return 'warmup';
  return elapsedSeconds < phases.warmup + phases.contention
    ? 'contention'
    : 'recovery';
}

/** @param {LatencyMix} mix @param {number} iteration */
export function isLongRequest(mix, iteration) {
  // Routes alternate per iteration, so the mix alternates per pair: each route
  // then sees both latencies.
  return (
    mix === 'long' ||
    (mix === 'short_and_long' && Math.floor(iteration / 2) % 2 === 1)
  );
}

/**
 * Spreads the controls over the run, first and last included, so drift on the
 * runner shows up as control spread instead of as an offender's effect.
 *
 * @param {IsolationArm[]} arms @param {number} controls @returns {IsolationArm[]}
 */
export function isolationStagePlan(arms, controls) {
  if (controls < 2) throw new Error('isolation needs at least two controls');
  const offenders = arms.filter((arm) => arm !== 'control');
  /** @type {IsolationArm[]} */
  const plan = ['control'];
  for (let gap = 0; gap < controls - 1; gap += 1) {
    plan.push(
      ...offenders.slice(
        Math.round((gap * offenders.length) / (controls - 1)),
        Math.round(((gap + 1) * offenders.length) / (controls - 1)),
      ),
      'control',
    );
  }
  return plan;
}

/**
 * Error codes a caller can see during an arm. k6 reports only the tagged series
 * it is told about, so the set is fixed; `OTHER` keeps a new code visible.
 */
export const refusalCodes = [
  'AI_SERVICE_CONTRACT_VIOLATION',
  'AI_SERVICE_UNAVAILABLE',
  'CONCURRENCY_LIMIT',
  'INVALID_REQUEST',
  'INVALID_USER_IDENTITY',
  'RATE_LIMITED',
  'SERVICE_OVERLOADED',
  'NO_RESPONSE',
  'OTHER',
];

/** @param {number} status @param {unknown} body @returns {string} */
export function refusalCodeOf(status, body) {
  if (status === 0) return 'NO_RESPONSE';
  const code = /"code":"([A-Z_]+)"/.exec(String(body))?.[1] ?? '';
  return refusalCodes.includes(code) ? code : 'OTHER';
}

/**
 * A victim route that a control never accepts means a broken harness, and every
 * later arm would only repeat it.
 *
 * @param {RouteOutcomes} victim @param {Record<string, number>} refusals
 */
export function assertControlAccepted(victim, refusals) {
  const rejected = victimRoutes.filter(
    (route) => (victim[route]?.accepted ?? 0) === 0,
  );
  if (rejected.length === 0) return;
  throw new Error(
    `the control never accepted ${rejected.join(', ')}: ${JSON.stringify(refusals)}`,
  );
}

/** @param {number[]} values @returns {number | null} */
export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/** @param {RouteOutcome | undefined} outcome @returns {number | null} */
function acceptedShare(outcome) {
  return outcome === undefined || outcome.requests === 0
    ? null
    : outcome.accepted / outcome.requests;
}

/**
 * Judges one arm's victim against the median of the same run's controls.
 *
 * A refused victim is as harmed as a slow one, and refusals make the accepted
 * p95 look better, so both the p95 ratio and the accepted share must hold.
 *
 * @param {RouteOutcomes} victim
 * @param {RouteOutcomes[]} controls
 * @param {IsolationTolerance | undefined} tolerance
 * @param {number} minimumSamples
 * @returns {RouteVerdict[]}
 */
export function judgeVictim(victim, controls, tolerance, minimumSamples) {
  return victimRoutes.map((route) => {
    const outcome = victim[route];
    const controlOutcomes = controls.map((control) => control[route]);
    const controlP95Ms = median(
      controlOutcomes.flatMap((control) =>
        typeof control?.p95Ms === 'number' ? [control.p95Ms] : [],
      ),
    );
    const p95Ms = outcome?.p95Ms ?? null;
    const share = acceptedShare(outcome);
    const p95Ratio =
      p95Ms === null || controlP95Ms === null || controlP95Ms <= 0
        ? null
        : p95Ms / controlP95Ms;
    const result = {
      route,
      controlP95Ms,
      p95Ms,
      p95Ratio,
      acceptedShare: share,
    };
    const sampled = [outcome, ...controlOutcomes].every(
      (item) => item !== undefined && item.requests >= minimumSamples,
    );
    if (!sampled || controls.length < 2 || controlP95Ms === null) {
      return { ...result, verdict: 'inconclusive' };
    }
    if (tolerance === undefined) return { ...result, verdict: 'uncalibrated' };
    const isolated =
      p95Ratio !== null &&
      share !== null &&
      p95Ratio <= tolerance.p95Ratio &&
      share >= tolerance.minimumAcceptedShare;
    return { ...result, verdict: isolated ? 'isolated' : 'breached' };
  });
}

/**
 * Turns repeated controls into the tolerance a later validation run must meet:
 * the worst control p95 over its own run's median, rounded up to 0.05, and the
 * lowest control accepted share. Controls compare only within one run, so a
 * faster VM in another repetition cannot widen the bound.
 *
 * @param {RouteOutcomes[][]} controlsByRun
 * @param {number} minimumSamples
 * @returns {{p95Ratio: number, minimumAcceptedShare: number} | undefined}
 */
export function calibrateTolerance(controlsByRun, minimumSamples) {
  let worstRatio = 1;
  let lowestShare = 1;
  if (controlsByRun.length === 0) return undefined;
  for (const controls of controlsByRun) {
    if (controls.length < 2) return undefined;
    for (const route of victimRoutes) {
      const outcomes = controls.map((control) => control[route]);
      const p95s = outcomes.flatMap((outcome) =>
        typeof outcome?.p95Ms === 'number' ? [outcome.p95Ms] : [],
      );
      const middle = median(p95s);
      if (
        middle === null ||
        middle <= 0 ||
        p95s.length !== controls.length ||
        outcomes.some((outcome) => (outcome?.requests ?? 0) < minimumSamples)
      ) {
        return undefined;
      }
      worstRatio = Math.max(worstRatio, ...p95s.map((p95) => p95 / middle));
      lowestShare = Math.min(
        lowestShare,
        ...outcomes.map((outcome) => acceptedShare(outcome) ?? 0),
      );
    }
  }
  return {
    // At least 1.05: a 2 s stub makes control noise far smaller than any
    // difference a caller could notice.
    p95Ratio: Math.max(1.05, Math.ceil((worstRatio - 1e-9) * 20) / 20),
    minimumAcceptedShare: Math.floor(lowestShare * 1000) / 1000,
  };
}

/**
 * Whether one pressure signal separates the stages that broke the victim from
 * those that did not. Only a separating signal yields a threshold candidate
 * for #2424; otherwise the break had another cause.
 *
 * One sample over the threshold starts a refusal that lasts at least the
 * 20-second hold window. So a stage that kept the victim whole counts with its
 * highest sample, and a stage that broke it with its p95: about one sample in
 * 20, enough to keep the refusal active.
 *
 * @param {Array<{p95: number | null, max: number | null, breached: boolean}>} stages
 * @returns {{highestIsolated: number | null, lowestBreached: number | null, separates: boolean}}
 */
export function pressureCandidate(stages) {
  /** @param {boolean} breached */
  const values = (breached) =>
    stages
      .flatMap((stage) =>
        stage.breached === breached ? [breached ? stage.p95 : stage.max] : [],
      )
      .filter((value) => value !== null);
  const isolated = values(false);
  const broken = values(true);
  const highestIsolated = isolated.length === 0 ? null : Math.max(...isolated);
  const lowestBreached = broken.length === 0 ? null : Math.min(...broken);
  return {
    highestIsolated,
    lowestBreached,
    separates:
      highestIsolated !== null &&
      lowestBreached !== null &&
      lowestBreached > highestIsolated,
  };
}

/**
 * Requests one Organization held at once inside a window, from completed
 * request intervals.
 *
 * @param {Array<{startMs: number, endMs: number}>} intervals
 * @param {number} fromMs @param {number} toMs
 * @returns {{mean: number, peak: number}}
 */
export function heldConcurrency(intervals, fromMs, toMs) {
  if (toMs <= fromMs) throw new Error('invalid concurrency window');
  /** @type {Array<{at: number, change: number}>} */
  const edges = [];
  let heldMs = 0;
  for (const interval of intervals) {
    const start = Math.max(fromMs, interval.startMs);
    const end = Math.min(toMs, interval.endMs);
    if (end <= start) continue;
    heldMs += end - start;
    edges.push({ at: start, change: 1 }, { at: end, change: -1 });
  }
  // A slot freed and retaken in the same millisecond is one slot.
  edges.sort((left, right) => left.at - right.at || left.change - right.change);
  let held = 0;
  let peak = 0;
  for (const edge of edges) {
    held += edge.change;
    peak = Math.max(peak, held);
  }
  return { mean: heldMs / (toMs - fromMs), peak };
}

/**
 * Reads `request_completed` log lines per API key owner. An assertion refused
 * before admission carries its key but no Organization, so the key decides.
 *
 * @param {string} logText
 * @param {Record<string, string>} actorByApiKeyId
 * @param {number} fromMs @param {number} toMs
 */
export function organizationActivity(logText, actorByApiKeyId, fromMs, toMs) {
  /** @type {Record<string, {responses: number, accepted: number, refusalsByCode: Record<string, number>, intervals: Array<{startMs: number, endMs: number}>}>} */
  const actors = {};
  for (const actor of Object.values(actorByApiKeyId)) {
    actors[actor] = actors[actor] ?? {
      responses: 0,
      accepted: 0,
      refusalsByCode: {},
      intervals: [],
    };
  }
  for (const line of logText.split(/\r?\n/)) {
    if (!line.includes('request_completed')) continue;
    /** @type {Record<string, unknown>} */
    let event;
    try {
      event = /** @type {Record<string, unknown>} */ (
        JSON.parse(line.slice(line.indexOf('{')))
      );
    } catch {
      continue;
    }
    const actor =
      typeof event.api_key_id === 'string'
        ? actorByApiKeyId[event.api_key_id]
        : undefined;
    const endMs =
      typeof event.time === 'string' ? Date.parse(event.time) : event.time;
    if (
      actor === undefined ||
      typeof endMs !== 'number' ||
      !Number.isFinite(endMs) ||
      typeof event.total_ms !== 'number' ||
      typeof event.http_status !== 'number'
    ) {
      continue;
    }
    const activity = actors[actor];
    activity.intervals.push({ startMs: endMs - event.total_ms, endMs });
    if (endMs < fromMs || endMs >= toMs) continue;
    activity.responses += 1;
    if (event.http_status < 400) {
      activity.accepted += 1;
      continue;
    }
    const code =
      typeof event.error_code === 'string' ? event.error_code : 'NO_ERROR_CODE';
    const key = `${event.http_status} ${code}`;
    activity.refusalsByCode[key] = (activity.refusalsByCode[key] ?? 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(actors).map(([actor, { intervals, ...activity }]) => [
      actor,
      {
        ...activity,
        heldConcurrency: heldConcurrency(intervals, fromMs, toMs),
      },
    ]),
  );
}

/** @param {string} metricsText @returns {Record<string, number>} */
export function sumMetricsByName(metricsText) {
  /** @type {Record<string, number>} */
  const totals = {};
  for (const line of metricsText.split('\n')) {
    const match = /^([a-zA-Z_:][\w:]*)(?:\{.*\})?\s+(\S+)$/.exec(line);
    const value = Number(match?.[2]);
    if (match === null || !Number.isFinite(value)) continue;
    totals[match[1]] = (totals[match[1]] ?? 0) + value;
  }
  return totals;
}
