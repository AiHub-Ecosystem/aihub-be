import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { OPERATION_CATALOG } from './catalog/operations/operation-catalog';
import { createHttpApplication } from './create-http-application';

describe('createHttpApplication', () => {
  it('keeps the catalog body limit and request-id header on a composed route', async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => 'req_01J00000000000000000000000' }),
    );
    createHttpApplication(nestApp, { trustedProxyIp: '127.0.0.1' });
    const app = nestApp.getHttpAdapter().getInstance();
    const operation = OPERATION_CATALOG['writing.task1.grade'];
    app.post(operation.path, async () => ({ ok: true }));
    await nestApp.init();
    await app.ready();

    const oversized = await app.inject({
      method: 'POST',
      url: operation.path,
      headers: {
        'content-type': 'application/json',
        'content-length': String(operation.maxBodyBytes + 1),
      },
      payload: '{}',
    });
    const accepted = await app.inject({
      method: 'POST',
      url: operation.path,
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });

    expect(oversized.statusCode).toBe(413);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.headers['x-request-id']).toBe(
      'req_01J00000000000000000000000',
    );
    await nestApp.close();
  });

  it('registers the metrics route', async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => 'req_01J00000000000000000000000' }),
    );
    createHttpApplication(nestApp, { trustedProxyIp: '127.0.0.1' });
    await nestApp.init();
    const response = await nestApp
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'GET', url: '/metrics' });

    expect(response.statusCode).toBe(200);
    await nestApp.close();
  });
});
