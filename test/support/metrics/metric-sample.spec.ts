import { type Server, createServer } from 'node:http';

import { requiredMetricSum } from './metric-sample';

const HEAP = 'aihub_process_heap_used_bytes';
const QUEUE = 'aihub_downstream_pool_queued';
const ORIGIN = 'https://ai-writing.test';

describe('requiredMetricSum (#2332)', () => {
  let server: Server;
  let url: string;
  let status = 200;
  let body = '';

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(status, { 'content-type': 'text/plain' });
      response.end(body);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('loopback metrics server has no port');
    }
    url = `http://127.0.0.1:${address.port}/metrics`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('rejects a non-success response naming the observation', async () => {
    status = 503;
    body = 'metrics collection failed';

    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      new RegExp(`${HEAP} failed: HTTP 503`),
    );
  });

  it('rejects when only unrelated families are present', async () => {
    status = 200;
    body = '# TYPE unrelated_total counter\nunrelated_total 7\n';

    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      new RegExp(`${HEAP} missing`),
    );
  });

  it('does not let HELP/TYPE declarations satisfy presence', async () => {
    body = `# HELP ${HEAP} test\n# TYPE ${HEAP} gauge\n`;

    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      new RegExp(`${HEAP} missing`),
    );
  });

  it('rejects non-finite sample values', async () => {
    body = `${HEAP} NaN\n`;
    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      /non-finite/,
    );
    body = `${HEAP} +Inf\n`;
    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      /non-finite/,
    );
  });

  it('rejects a heap observation that is not positive', async () => {
    body = `${HEAP} 0\n`;

    await expect(requiredMetricSum(url, HEAP, 'positive')).rejects.toThrow(
      /out of range/,
    );
  });

  it('sums every matching sample', async () => {
    body = `${HEAP} 100\n${HEAP} 50\n`;

    await expect(requiredMetricSum(url, HEAP, 'positive')).resolves.toBe(150);
  });

  it('accepts a present zero queue sample for the expected origin', async () => {
    body = `${QUEUE}{origin="${ORIGIN}"} 0\n`;

    await expect(
      requiredMetricSum(url, QUEUE, 'non-negative', { origin: ORIGIN }),
    ).resolves.toBe(0);
  });

  it('rejects when the expected origin series is absent', async () => {
    body = `${QUEUE}{origin="https://other.test"} 5\n`;

    await expect(
      requiredMetricSum(url, QUEUE, 'non-negative', { origin: ORIGIN }),
    ).rejects.toThrow(new RegExp(`${QUEUE} missing`));
  });

  it('rejects a negative queue sum', async () => {
    body = `${QUEUE}{origin="${ORIGIN}"} -1\n`;

    await expect(
      requiredMetricSum(url, QUEUE, 'non-negative', { origin: ORIGIN }),
    ).rejects.toThrow(/out of range/);
  });
});
