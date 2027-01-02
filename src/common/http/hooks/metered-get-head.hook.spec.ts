import Fastify, { type FastifyInstance } from 'fastify';

import { registerMeteredGetHeadGuard } from './metered-get-head.hook';

describe('registerMeteredGetHeadGuard', () => {
  let app: FastifyInstance;
  const handled = jest.fn(async () => Promise.resolve({ ok: true }));

  beforeEach(async () => {
    handled.mockClear();
    app = Fastify();
    registerMeteredGetHeadGuard(app);
    app.get('/v2/ielts/writing/progress-insights', handled);
    app.get('/v2/ielts/speaking/responses/:response_id', handled);
    await app.ready();
  });

  afterEach(async () => app.close());

  it('refuses HEAD on a model-metered GET before the handler runs', async () => {
    const response = await app.inject({
      method: 'HEAD',
      url: '/v2/ielts/writing/progress-insights?limit=20',
    });

    expect(response.statusCode).toBe(404);
    expect(handled).not.toHaveBeenCalled();
  });

  it('refuses HEAD on a percent-encoded spelling of a metered GET', async () => {
    const response = await app.inject({
      method: 'HEAD',
      url: '/v2/ielts/writing/progress-%69nsights',
    });

    expect(response.statusCode).toBe(404);
    expect(handled).not.toHaveBeenCalled();
  });

  it('keeps HEAD working on an unmetered GET', async () => {
    const response = await app.inject({
      method: 'HEAD',
      url: '/v2/ielts/speaking/responses/resp_1',
    });

    expect(response.statusCode).toBe(200);
    expect(handled).toHaveBeenCalledTimes(1);
  });
});
