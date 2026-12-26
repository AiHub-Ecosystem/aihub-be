// A stand-in application process for the per-slot scrape regression (#2313).
// It serves the real AIHUB metric registry with the real email-delivery
// producer, so the scraped counter has the exact name, labels and exposition
// format Production emits. Usage: bun slot-metrics-producer.ts PORT FAILURES
// POST /__test/record-failure records one more terminal failure.
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';

import {
  METRICS_ROUTE_PATH,
  getMetrics,
  getMetricsContentType,
} from '@/common/observability/metrics/metrics';
import {
  recordEmailDeliveryFailed,
  registerEmailDeliveryMetrics,
} from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';

const [portText, failuresText] = process.argv.slice(2);
const port = Number(portText);
const failures = Number(failuresText ?? '0');
if (!Number.isInteger(port) || !Number.isInteger(failures) || failures < 0) {
  throw new Error('usage: slot-metrics-producer.ts PORT FAILURES');
}

const KIND = 'verification_email';
registerEmailDeliveryMetrics([KIND], []);
for (let index = 0; index < failures; index += 1)
  recordEmailDeliveryFailed(KIND);

async function respond(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (request.method === 'GET' && pathname === METRICS_ROUTE_PATH) {
    const body = await getMetrics();
    response.writeHead(200, { 'content-type': getMetricsContentType() });
    response.end(body);
    return;
  }
  if (request.method === 'POST' && pathname === '/__test/record-failure') {
    recordEmailDeliveryFailed(KIND);
    response.end('recorded\n');
    return;
  }
  response.writeHead(404);
  response.end('not found\n');
}

const server = createServer((request, response) => {
  void respond(request, response);
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`ready ${port}\n`);
});
