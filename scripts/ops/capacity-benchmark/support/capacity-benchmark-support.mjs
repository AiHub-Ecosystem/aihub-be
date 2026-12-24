import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import process from 'node:process';

const fixtureRoot = process.env.BENCHMARK_FIXTURE_ROOT ?? '/fixtures';
const redisTarget = process.env.BENCHMARK_REDIS_TARGET ?? 'redis:6379';
const oneWayDelayMs = Number(
  process.env.BENCHMARK_REDIS_ONE_WAY_DELAY_MS ?? '30',
);
const stubLatencyMs = Number(process.env.BENCHMARK_STUB_LATENCY_MS ?? '2000');
const stubErrorRate = Number(process.env.BENCHMARK_STUB_ERROR_RATE ?? '0');
const stubLongLatencyMs = Number(
  process.env.BENCHMARK_STUB_LONG_LATENCY_MS ?? '8000',
);
// The isolation profile marks a slow request here; support/ is not mounted
// beside this file, so the marker is repeated and the spec compares the two.
const LONG_REQUEST_MARKER = 'BENCHMARK_LONG';
const PART_GRADING_ROUTE = '/api/v2/speaking/parts/grading';

if (
  !Number.isInteger(oneWayDelayMs) ||
  oneWayDelayMs < 0 ||
  !Number.isInteger(stubLatencyMs) ||
  stubLatencyMs < 0 ||
  !Number.isInteger(stubLongLatencyMs) ||
  stubLongLatencyMs < 0 ||
  !Number.isFinite(stubErrorRate) ||
  stubErrorRate < 0 ||
  stubErrorRate > 1
) {
  throw new Error('invalid capacity benchmark latency or error-rate setting');
}

/** @type {Map<string, Buffer>} */
const fixtures = new Map([
  [
    '/v1/grading-feedback-task1',
    await readFile(`${fixtureRoot}/ai-writing/grade-task1.response.json`),
  ],
  [
    '/v1/grading-feedback-task2',
    await readFile(`${fixtureRoot}/ai-writing/grade-task2.response.json`),
  ],
  [
    '/api/v1/speaking/grading',
    await readFile(`${fixtureRoot}/ai-speaking/grading.response.json`),
  ],
  [
    '/api/v1/speaking/grading-json',
    await readFile(`${fixtureRoot}/ai-speaking/grading.response.json`),
  ],
  [
    PART_GRADING_ROUTE,
    await readFile(`${fixtureRoot}/ai-speaking/grading-v2-part-post.200.json`),
  ],
]);

/** @type {Map<string, number>} */
const requests = new Map();
/** @type {Map<string, number>} */
const errors = new Map();

/** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
function handleStubRequest(request, response) {
  if (request.method === 'GET' && request.url === '/__health') {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
    return;
  }
  if (request.method === 'GET' && request.url === '/__stats') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        requests: mapToRecord(requests),
        errors: mapToRecord(errors),
        redisOneWayDelayMs: oneWayDelayMs,
        redisRoundTripDelayMs: oneWayDelayMs * 2,
        stubLatencyMs,
        stubErrorRate,
      }),
    );
    return;
  }
  if (request.method === 'POST' && request.url === '/__stats/reset') {
    requests.clear();
    errors.clear();
    request.resume();
    response.writeHead(204).end();
    return;
  }

  if (request.method === 'POST' && request.url === '/__assertion') {
    request.resume();
    signedAssertion().then(
      (assertion) => response.writeHead(200).end(assertion),
      () => response.writeHead(500).end(),
    );
    return;
  }

  const fixture = fixtures.get(request.url ?? '');
  if (request.method !== 'POST' || fixture === undefined) {
    request.resume();
    response.writeHead(404).end();
    return;
  }

  const route = request.url ?? '';
  const requestCount = (requests.get(route) ?? 0) + 1;
  requests.set(route, requestCount);
  /** @type {Buffer[]} */
  const chunks = [];
  request.on('data', (/** @type {Buffer} */ chunk) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const latencyMs = body.includes(LONG_REQUEST_MARKER)
      ? stubLongLatencyMs
      : stubLatencyMs;
    setTimeout(() => {
      const errorCount = errors.get(route) ?? 0;
      const shouldFail = Math.floor(requestCount * stubErrorRate) > errorCount;
      if (shouldFail) {
        errors.set(route, errorCount + 1);
        response.writeHead(503, {
          'content-type': 'application/json',
          'x-benchmark-stub-error': 'true',
        });
        response.end('{"detail":"controlled benchmark stub failure"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        route === PART_GRADING_ROUTE ? partResult(fixture, body) : fixture,
      );
    }, latencyMs);
  });
}

/**
 * The provider answers a Part with the identifier it was asked for, and the
 * gateway refuses any other; the captured fixture redacts it.
 *
 * @param {Buffer} fixture @param {string} body
 */
function partResult(fixture, body) {
  const requested = /"part_result_id":"([\w-]+)"/.exec(body)?.[1] ?? '';
  return fixture
    .toString('utf8')
    .replace(/("part_result_id":\s*")[^"]*"/, `$1${requested}"`);
}

/** @type {{issuer: string, kid: string, userId: string, privateKey: import('node:crypto').KeyObject} | undefined} */
let assertionSigner;

/**
 * Signs one Signed User Assertion with the seeded disposable key. k6 0.54 has
 * no RSA signing, and each assertion is single-use, so none can be prepared.
 */
async function signedAssertion() {
  if (assertionSigner === undefined) {
    const seed =
      /** @type {{isolation: {signedOffender: {issuer: string, kid: string, userId: string, privateKeyPem: string}}}} */ (
        JSON.parse(await readFile('/data/credentials.json', 'utf8'))
      ).isolation.signedOffender;
    assertionSigner = {
      issuer: seed.issuer,
      kid: seed.kid,
      userId: seed.userId,
      privateKey: createPrivateKey(seed.privateKeyPem),
    };
  }
  const { issuer, kid, userId, privateKey } = assertionSigner;
  const now = Math.floor(Date.now() / 1000);
  /** @param {unknown} value */
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const content = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode({
    iss: issuer,
    aud: 'aihub',
    sub: userId,
    jti: randomUUID(),
    iat: now,
    exp: now + 240,
  })}`;
  const signature = sign('sha256', Buffer.from(content), privateKey);
  return `${content}.${signature.toString('base64url')}`;
}

/** @param {Map<string, number>} values @returns {Record<string, number>} */
function mapToRecord(values) {
  /** @type {Record<string, number>} */
  const record = {};
  for (const [key, value] of values) record[key] = value;
  return record;
}

// Production reaches AI Writing and AI Speaking at separate origins, and the
// gateway keeps one connection pool per origin, so each service gets a port.
const writingServer = createHttpServer(handleStubRequest);
const speakingServer = createHttpServer(handleStubRequest);
writingServer.listen(8080, '0.0.0.0');
speakingServer.listen(8081, '0.0.0.0');

// Delay every chunk by the same one-way latency without holding back the chunks
// behind it, like a link delay. Pausing the source per chunk serialized the
// stream and stretched the configured 60 ms round trip to as much as 120 ms.
// Equal-delay timers fire in insertion order, so byte order is kept; the source
// pauses only when the destination applies backpressure.
/** @param {import('node:stream').Duplex} source @param {import('node:stream').Duplex} destination */
function forwardDelayed(source, destination) {
  source.on('data', (/** @type {Buffer} */ chunk) => {
    setTimeout(() => {
      if (destination.destroyed) return;
      if (!destination.write(chunk) && !source.isPaused()) {
        source.pause();
        destination.once('drain', () => {
          source.resume();
        });
      }
    }, oneWayDelayMs);
  });
  source.on('end', () => {
    setTimeout(() => {
      destination.end();
    }, oneWayDelayMs);
  });
  source.on('error', () => destination.destroy());
}

const redisServer = createTcpServer((client) => {
  const [host, portText] = redisTarget.split(':');
  if (host === undefined || portText === undefined) {
    throw new Error('invalid capacity benchmark Redis target');
  }
  const upstream = connect(Number(portText), host);
  // ioredis disables Nagle on its socket. Without the same here, a command
  // longer than one TCP segment (the retry-budget EVAL) waits a delayed ACK,
  // about 40 ms, that the real link does not add.
  client.setNoDelay(true);
  upstream.setNoDelay(true);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  forwardDelayed(client, upstream);
  forwardDelayed(upstream, client);
});

redisServer.listen(6379, '0.0.0.0');

async function close() {
  await Promise.all([
    new Promise((resolve) => writingServer.close(resolve)),
    new Promise((resolve) => speakingServer.close(resolve)),
    new Promise((resolve) => redisServer.close(resolve)),
  ]);
}

process.once('SIGTERM', () => void close());
process.once('SIGINT', () => void close());
