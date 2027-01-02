import Fastify, { type FastifyInstance } from 'fastify';

import { registerRetiredOperationGuard } from './retired-operation.hook';
import { registerSecurityHeaders } from './security-headers.hook';

describe('registerRetiredOperationGuard', () => {
  let app: FastifyInstance;
  const handled = jest.fn(async () => Promise.resolve({ ok: true }));

  beforeEach(async () => {
    handled.mockClear();
    app = Fastify();
    registerRetiredOperationGuard(app);
    registerSecurityHeaders(app);
    for (const path of [
      '/v1/ielts/speaking/grading',
      '/v1/ielts/speaking/grading-json',
      '/v1/ielts/writing/task1/grade',
      '/v2/ielts/speaking/questions/grade',
    ]) {
      app.post(path, handled);
    }
    await app.ready();
  });

  afterEach(async () => app.close());

  it('answers 410 with the v2 successor before the handler runs', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading?trace=1',
    });

    expect(response.statusCode).toBe(410);
    expect(response.json()).toEqual({
      error: {
        code: 'API_VERSION_RETIRED',
        message:
          'API route speaking.grading is retired; use speaking.v2.question-grading',
        request_id: 'unknown',
        retryable: false,
        details: {
          route_id: 'speaking.grading',
          successor: {
            id: 'speaking.v2.question-grading',
            method: 'POST',
            path: '/v2/ielts/speaking/questions/grade',
            docs: '/docs?version=v2#speaking.v2.question-grading',
          },
        },
      },
    });
    expect(response.headers['sunset']).toBe('Sat, 02 Jan 2027 03:28:00 GMT');
    expect(response.headers['link']).toContain('rel="successor-version"');
    expect(handled).not.toHaveBeenCalled();
  });

  it('names the client impact of the route without a successor', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      payload: { audio_url: 'https://example.com/a.wav' },
    });

    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({
      error: {
        code: 'API_VERSION_RETIRED',
        details: {
          route_id: 'speaking.grading-json',
          successor: null,
        },
      },
    });
    expect(response.body).toContain('v2 grading-job flow');
    expect(response.headers).not.toHaveProperty('link');
    expect(handled).not.toHaveBeenCalled();
  });

  it('refuses a percent-encoded spelling of the path', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/%67rading',
    });

    expect(response.statusCode).toBe(410);
    expect(handled).not.toHaveBeenCalled();
  });

  it.each([
    '/v1/ielts/writing/task1/grade',
    '/v2/ielts/speaking/questions/grade',
  ])('leaves %s alone', async (url) => {
    const response = await app.inject({ method: 'POST', url });

    expect(response.statusCode).toBe(200);
  });
});
