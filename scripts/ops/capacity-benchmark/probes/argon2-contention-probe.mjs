/// <reference types="node" />

import { createPublicKey } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const PROBE_PORT = 39117;
const PROBE_INTERVAL_MS = 100;
/** @typedef {'idle' | 'burst'} ProbePhase */
/** @typedef {{dnsLookupMs: number[], jwtVerifyMs: number[], failures: number, processRssPeakBytes: number}} ProbeSamples */
/** @typedef {{dnsLookupSampleCount: number, dnsLookupP95Ms: number | null, jwtVerifySampleCount: number, jwtVerifyP95Ms: number | null, probeFailures: number, processRssPeakBytes: number}} ProbeSummary */
/** @typedef {{waits: number, refusals: number}} QueueMetrics */
/** @typedef {{startedAt: string, completedAt: string, result: string}} ChartVerification */
/** @typedef {{kind: string} | undefined} ChartVerificationResult */
// The app's own module types, so a changed signature fails the type check
// instead of crashing the app in the middle of a run.
/** @typedef {typeof import('../../../../src/modules/writing/chart-uploads/application/image/writing-chart-image-verifier.js')} ChartVerifierModule */
/** @typedef {typeof import('../../../../src/modules/writing/chart-uploads/application/image/writing-chart-image-processing.js')} ChartProcessingModule */
/** @typedef {typeof import('../../../../src/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy.js')} ChartPolicyModule */
/** @typedef {{default: (input: {create: {width: number, height: number, channels: number, background: {r: number, g: number, b: number, alpha: number}}}) => {png: () => {toBuffer: () => Promise<Uint8Array>}}}} SharpModule */
/** @type {Record<ProbePhase, ProbeSamples>} */
const phaseSamples = { idle: emptySamples(), burst: emptySamples() };
/** @type {'off' | ProbePhase} */
let phase = 'off';
let probeInFlight = false;
/** @type {Promise<ChartVerification> | undefined} */
let chartVerification;
let chartVerificationRequested = false;
/** @type {(() => Promise<{kind: string} | undefined>) | undefined} */
let verifyChart;
let queueWaitBaseline = 0;
const requireFromApp = createRequire('/app/package.json');

/** @param {number[]} samples @param {number} fraction @returns {number | null} */
export function percentile(samples, fraction) {
  if (samples.length === 0) return null;
  const ordered = [...samples].sort((left, right) => left - right);
  const value = ordered[Math.ceil(fraction * ordered.length) - 1];
  return value === undefined ? null : Number(value.toFixed(3));
}

/** @param {ProbeSamples} samples @returns {ProbeSummary} */
export function summarizeProbeSamples(samples) {
  return {
    dnsLookupSampleCount: samples.dnsLookupMs.length,
    dnsLookupP95Ms: percentile(samples.dnsLookupMs, 0.95),
    jwtVerifySampleCount: samples.jwtVerifyMs.length,
    jwtVerifyP95Ms: percentile(samples.jwtVerifyMs, 0.95),
    probeFailures: samples.failures,
    processRssPeakBytes: samples.processRssPeakBytes,
  };
}

/** @param {string} metricsText */
export function parseArgon2QueueMetrics(metricsText) {
  /** @param {string} name */
  const counter = (name) => {
    const value = new RegExp(`^${name}\\s+([0-9]+(?:\\.[0-9]+)?)$`, 'm').exec(
      metricsText,
    )?.[1];
    return value === undefined ? 0 : Number(value);
  };
  return {
    waits: counter('aihub_argon2_queue_waits_total'),
    refusals: counter('aihub_argon2_queue_refusals_total'),
  };
}

/** @param {string} metricsText */
export function parseDownstreamQueued(metricsText) {
  let queued = 0;
  for (const match of metricsText.matchAll(
    /^aihub_downstream_pool_queued(?:\{[^}]*\})?\s+([0-9]+(?:\.[0-9]+)?)$/gm,
  )) {
    queued += Number(match[1]);
  }
  return queued;
}

/** @returns {ProbeSamples} */
function emptySamples() {
  return {
    dnsLookupMs: [],
    jwtVerifyMs: [],
    failures: 0,
    processRssPeakBytes: 0,
  };
}

/** @param {() => Promise<unknown>} operation @returns {Promise<number>} */
async function timed(operation) {
  const start = performance.now();
  await operation();
  return performance.now() - start;
}

/** @returns {Promise<string>} */
async function appMetricsText() {
  const response = await fetch('http://127.0.0.1:3000/metrics');
  if (!response.ok) throw new Error('could not read app metrics');
  return response.text();
}

/** @returns {Promise<QueueMetrics>} */
async function currentArgon2QueueMetrics() {
  return parseArgon2QueueMetrics(await appMetricsText());
}

// The idle window must measure an idle process. A preceding overload stage can
// leave over a hundred requests queued per downstream pool, and draining them
// keeps the CPU-limited process too busy to take idle samples.
/** @returns {Promise<number>} */
async function waitForDownstreamDrain() {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const queued = parseDownstreamQueued(await appMetricsText());
    if (queued === 0 || Date.now() > deadline) return queued;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** @returns {Promise<number>} */
async function waitForArgon2QueueWait() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { waits } = await currentArgon2QueueMetrics();
    if (waits > queueWaitBaseline) return waits;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Argon2 queue wait was not observed during the login burst');
}

async function startProbeServer() {
  const encodedKey = process.env.AIHUB_BENCHMARK_JWT_PRIVATE_KEY_B64;
  if (encodedKey === undefined || encodedKey.length === 0) {
    throw new Error('capacity probe requires the benchmark JWT key');
  }

  const { SignJWT, importPKCS8, importSPKI, jwtVerify } =
    await importJoseFromApp();
  const privateKeyPem = Buffer.from(encodedKey, 'base64').toString('utf8');
  const signingKey = await importPKCS8(privateKeyPem, 'RS256');
  const publicKeyPem = createPublicKey(privateKeyPem)
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const verificationKey = await importSPKI(publicKeyPem, 'RS256');
  const token = await new SignJWT({ sub: 'capacity-probe' })
    .setProtectedHeader({ alg: 'RS256', kid: 'capacity-probe' })
    .setIssuedAt()
    // Signed once at app start and verified when the Argon2 stage runs, which
    // is more than an hour later in the full profile; outlive any run.
    .setExpirationTime('12h')
    .sign(signingKey);

  const [{ default: sharp }, verifierModule, processingModule, policyModule] =
    await Promise.all([
      importSharpFromApp(),
      importChartVerifierFromApp(),
      importChartProcessingFromApp(),
      importChartPolicyFromApp(),
    ]);
  const verifier = /** @type {ChartVerifierModule} */ (verifierModule);
  const processing = /** @type {ChartProcessingModule} */ (processingModule);
  const policy = /** @type {ChartPolicyModule} */ (policyModule);
  const chartBytes = await sharp({
    create: {
      width: 32,
      height: 32,
      channels: 4,
      background: { r: 20, g: 30, b: 40, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  verifyChart = async () => {
    const admission = policy.reserveWritingChartRasterImageProcessing();
    try {
      return await processing.serializeWritingChartImageProcessing(
        admission,
        AbortSignal.timeout(60_000),
        async () =>
          verifier.sanitizeWritingChartImage({
            contentType: 'image/png',
            bytes: chartBytes,
          }),
      );
    } finally {
      admission.release();
    }
  };

  const interval = setInterval(() => {
    const samplePhase = phase;
    if (samplePhase === 'off' || probeInFlight) return;
    probeInFlight = true;
    const samples = phaseSamples[samplePhase];
    samples.processRssPeakBytes = Math.max(
      samples.processRssPeakBytes,
      process.memoryUsage().rss,
    );
    void Promise.all([
      timed(async () => lookup('benchmark-support')),
      timed(async () =>
        jwtVerify(token, verificationKey, { algorithms: ['RS256'] }),
      ),
    ])
      .then(([dnsLookupMs, jwtVerifyMs]) => {
        samples.dnsLookupMs.push(dnsLookupMs);
        samples.jwtVerifyMs.push(jwtVerifyMs);
        return undefined;
      })
      .catch(() => {
        samples.failures += 1;
        return undefined;
      })
      .finally(() => {
        probeInFlight = false;
      });
  }, PROBE_INTERVAL_MS);
  interval.unref();

  const server = createServer((request, response) => {
    void handleControlRequest(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'contention probe failed' });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PROBE_PORT, '127.0.0.1', () => resolve(undefined));
  });
  server.unref();
}

/** @returns {Promise<typeof import('jose')>} */
async function importJoseFromApp() {
  return /** @type {Promise<typeof import('jose')>} */ (
    import(pathToFileURL(requireFromApp.resolve('jose')).href)
  );
}

/** @returns {Promise<SharpModule>} */
async function importSharpFromApp() {
  return /** @type {Promise<SharpModule>} */ (
    import(pathToFileURL(requireFromApp.resolve('sharp')).href)
  );
}

/** @returns {Promise<ChartVerifierModule>} */
async function importChartVerifierFromApp() {
  return /** @type {Promise<ChartVerifierModule>} */ (
    import(
      /** @type {any} */ (
        '/app/dist/modules/writing/chart-uploads/application/image/writing-chart-image-verifier.js'
      )
    )
  );
}

/** @returns {Promise<ChartProcessingModule>} */
async function importChartProcessingFromApp() {
  return /** @type {Promise<ChartProcessingModule>} */ (
    import(
      /** @type {any} */ (
        '/app/dist/modules/writing/chart-uploads/application/image/writing-chart-image-processing.js'
      )
    )
  );
}

/** @returns {Promise<ChartPolicyModule>} */
async function importChartPolicyFromApp() {
  return /** @type {Promise<ChartPolicyModule>} */ (
    import(
      /** @type {any} */ (
        '/app/dist/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy.js'
      )
    )
  );
}

/** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
async function handleControlRequest(request, response) {
  if (request.method !== 'POST') {
    response.writeHead(405).end();
    return;
  }
  if (request.url === '/reset') {
    phase = 'off';
    const downstreamQueued = await waitForDownstreamDrain();
    if (downstreamQueued > 0) {
      sendJson(response, 409, {
        error: 'downstream pools did not drain',
        downstreamQueued,
      });
      return;
    }
    phaseSamples.idle = emptySamples();
    phaseSamples.burst = emptySamples();
    chartVerification = undefined;
    chartVerificationRequested = false;
    queueWaitBaseline = (await currentArgon2QueueMetrics()).waits;
    phase = 'idle';
    sendJson(response, 200, { phase });
    return;
  }
  if (request.url === '/burst') {
    const idle = summarizeProbeSamples(phaseSamples.idle);
    if (idle.dnsLookupSampleCount < 10 || idle.jwtVerifySampleCount < 10) {
      sendJson(response, 409, {
        error: 'insufficient idle probe samples',
        ...idle,
      });
      return;
    }
    phaseSamples.burst = emptySamples();
    const queueMetrics = await currentArgon2QueueMetrics();
    phase = 'burst';
    sendJson(response, 200, { ...idle, queueMetrics });
    return;
  }
  if (request.url === '/chart') {
    if (chartVerificationRequested) {
      sendJson(response, 409, {
        error: 'chart verification already started',
      });
      return;
    }
    chartVerificationRequested = true;
    const queueWaitCount = await waitForArgon2QueueWait();
    const startedAt = new Date().toISOString();
    if (verifyChart === undefined) {
      throw new Error('chart verification is not available');
    }
    chartVerification = verifyChart()
      .then((result) => result?.kind ?? 'rejected')
      // Nothing awaits this until `/stop`; an unhandled rejection would end the app.
      .catch((error) => `failed: ${String(error)}`)
      .then((result) => ({
        startedAt,
        completedAt: new Date().toISOString(),
        result,
      }));
    sendJson(response, 202, { accepted: true, queueWaitCount, startedAt });
    return;
  }
  if (request.url === '/stop') {
    phase = 'off';
    const chart = await chartVerification;
    const queueMetrics = await currentArgon2QueueMetrics();
    sendJson(response, 200, {
      idle: summarizeProbeSamples(phaseSamples.idle),
      burst: summarizeProbeSamples(phaseSamples.burst),
      chartVerification: chart ?? null,
      queueMetrics,
    });
    return;
  }
  response.writeHead(404).end();
}

/** @param {import('node:http').ServerResponse} response @param {number} statusCode @param {unknown} body */
function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

if (process.env.AIHUB_ARGON2_PROBE === '1') await startProbeServer();
