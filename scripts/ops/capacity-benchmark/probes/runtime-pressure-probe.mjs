/// <reference types="node" />

import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const PROBE_PORT = 39118;
// The default of AIHUB_PROCESS_PRESSURE_SAMPLE_MS: a p99 over another window
// would not be comparable with the thresholds #2424 enforces.
const SAMPLE_INTERVAL_MS = 1000;

/** @typedef {{eventLoopMs: number, heapRatio: number, eventLoopUtilization: number, rssBytes: number, heapUsedBytes: number, externalBytes: number}} RuntimeSample */
/** @typedef {{sample: () => {eventLoopMs: number, heapRatio: number}}} PressureSampler */

/** @param {number[]} values */
function distribution(values) {
  if (values.length === 0) return { p50: null, p95: null, max: null };
  const sorted = [...values].sort((left, right) => left - right);
  /** @param {number} fraction */
  const at = (fraction) =>
    Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(4));
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

/** @param {RuntimeSample[]} samples @param {number} cpuSeconds @param {number} seconds */
export function summarizeRuntimeSamples(samples, cpuSeconds, seconds) {
  /** @param {keyof RuntimeSample} field */
  const of = (field) => distribution(samples.map((sample) => sample[field]));
  return {
    sampleCount: samples.length,
    windowSeconds: Number(seconds.toFixed(1)),
    cpuSeconds: Number(cpuSeconds.toFixed(3)),
    eventLoopMs: of('eventLoopMs'),
    eventLoopUtilization: of('eventLoopUtilization'),
    heapRatio: of('heapRatio'),
    rssBytes: of('rssBytes'),
    heapUsedBytes: of('heapUsedBytes'),
    externalBytes: of('externalBytes'),
  };
}

async function startProbeServer() {
  // The application's own sampler, so a calibrated threshold means the same
  // number in the governor that later compares against it.
  const { resolve } = createRequire('/app/package.json');
  const module = /** @type {{default: Record<string, unknown>}} */ (
    await import(
      pathToFileURL(
        resolve(
          './dist/modules/gateway/admission/infrastructure/process-pressure/process-pressure-sampler.js',
        ),
      ).href
    )
  );
  const Sampler = /** @type {new () => PressureSampler} */ (
    module.default.ProcessPressureSampler
  );
  const sampler = new Sampler();
  /** @type {RuntimeSample[]} */
  let samples = [];
  let cpu = process.cpuUsage();
  let startedAt = performance.now();
  let utilization = performance.eventLoopUtilization();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {object[][]} */
  const ballast = [];

  /**
   * Holds live objects until the heap reaches the ratio. Objects, not numbers:
   * the collector has to walk them, as it would a real retained heap.
   *
   * @param {number} ratio
   */
  async function fillHeap(ratio) {
    while (sampler.sample().heapRatio < ratio) {
      ballast.push(Array.from({ length: 20_000 }, (_, index) => ({ index })));
      await new Promise((done) => setImmediate(done));
    }
  }

  function startSampling() {
    samples = [];
    sampler.sample();
    cpu = process.cpuUsage();
    startedAt = performance.now();
    utilization = performance.eventLoopUtilization();
    timer = setInterval(() => {
      const current = performance.eventLoopUtilization();
      const usage = process.memoryUsage();
      samples.push({
        ...sampler.sample(),
        eventLoopUtilization: performance.eventLoopUtilization(
          current,
          utilization,
        ).utilization,
        rssBytes: usage.rss,
        heapUsedBytes: usage.heapUsed,
        externalBytes: usage.external,
      });
      utilization = current;
    }, SAMPLE_INTERVAL_MS);
    timer.unref();
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://probe');
    /** @param {unknown} body */
    const reply = (body) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'POST' && url.pathname === '/start') {
      clearInterval(timer);
      const begin = async () => {
        await fillHeap(Number(url.searchParams.get('heapRatio') ?? 0));
        startSampling();
        reply({ started: true });
      };
      begin().catch((error) => response.writeHead(500).end(String(error)));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/stop') {
      clearInterval(timer);
      const used = process.cpuUsage(cpu);
      reply(
        summarizeRuntimeSamples(
          samples,
          (used.user + used.system) / 1_000_000,
          (performance.now() - startedAt) / 1000,
        ),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(PROBE_PORT, '127.0.0.1', () => done(undefined));
  });
  server.unref();
}

if (process.env.AIHUB_RUNTIME_PRESSURE_PROBE === '1') await startProbeServer();
