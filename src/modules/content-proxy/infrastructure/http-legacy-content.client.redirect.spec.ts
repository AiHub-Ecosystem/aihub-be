import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { REQ_ID } from '../../../../test/support/content-proxy/http-legacy-content.client.spec-support';
import { HttpLegacyContentClient } from './http-legacy-content.client';

describe('HttpLegacyContentClient /v2', () => {
  it('refuses a redirect without contacting its target (#2070)', async () => {
    let targetHits = 0;
    const target = createServer((_request, response) => {
      targetHits += 1;
      response.writeHead(200, {
        connection: 'close',
        'content-type': 'application/json',
      });
      response.end('{}');
    });
    const listen = (server: ReturnType<typeof createServer>) =>
      new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve()),
      );
    await listen(target);
    const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/redirected`;
    const redirecting = createServer((_request, response) => {
      response.writeHead(302, {
        connection: 'close',
        location: targetUrl,
      });
      response.end('redirect-body');
    });
    try {
      await listen(redirecting);
      const baseUrl = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
      const client = new HttpLegacyContentClient(baseUrl);
      const error: unknown = await client
        .fetchReadingTests(5, 1, REQ_ID)
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: 'AI_SERVICE_ERROR',
        retryable: false,
        downstreamStatus: 302,
      });
      expect(targetHits).toBe(0);
      expect(inspect(error, { depth: null })).not.toContain(targetUrl);
      expect(inspect(error, { depth: null })).not.toContain('redirect-body');
    } finally {
      redirecting.closeAllConnections();
      target.closeAllConnections();
      await Promise.all(
        [redirecting, target].map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
      );
    }
  });
});
